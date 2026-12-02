import { GoogleGenerativeAI } from '@google/generative-ai';
import admin from 'firebase-admin';

// 1. INICIALIZAR FIREBASE ADMIN
if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}
const db = admin.firestore();

// 2. INICIALIZAR GEMINI
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const MODELOS_RESPALDO = [
  process.env.GEMINI_MODEL || 'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.0-flash',
  'gemini-pro-latest'
];

export default async function handler(req, res) {
  // VALIDACIÓN DEL WEBHOOK (GET)
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === process.env.WEBHOOK_VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).json({ error: 'Token incorrecto' });
  }

  // RECEPCIÓN DE MENSAJES (POST)
  if (req.method === 'POST') {
    try {
      const body = req.body;

      if (body.object === 'whatsapp_business_account') {
        const value = body.entry?.[0]?.changes?.[0]?.value;
        const messages = value?.messages;
        const phoneId = value?.metadata?.phone_number_id || process.env.WHATSAPP_PHONE_ID;

        if (messages && messages[0] && messages[0].type === 'text') {
          const mensaje = messages[0];
          const messageId = mensaje.id;
          
          // CANDADO ANTI-DUPLICADOS (Evita respuestas dobles si Meta reintenta)
          const esNuevo = await registrarMensajeUnico(messageId);
          if (!esNuevo) {
            console.log(`Mensaje duplicado ignorado: ${messageId}`);
            return res.status(200).send('EVENT_RECEIVED');
          }
          const numeroRemitente = normalizarNumero(mensaje.from);
          const nombrePerfil = value?.contacts?.[0]?.profile?.name || 'Cliente WhatsApp';
          const textoRecibido = mensaje.text.body;
          const mensajeCitadoId = mensaje.context?.id || null;

          console.log(`Recibido de ${numeroRemitente} (${nombrePerfil}): ${textoRecibido}`);

          const configNegocio = await obtenerConfigNegocio(phoneId);

          // =========================================================
          // RUTA A: VERIFICAR SI ES EL ADMIN RESOLVIENDO UNA ESCALACIÓN
          // =========================================================
          if (configNegocio.adminPhone && numeroRemitente === configNegocio.adminPhone) {
            const escalacion = await buscarEscalacionPendiente(phoneId, mensajeCitadoId);
            if (escalacion) {
              await procesarSolucionAdmin(phoneId, configNegocio, escalacion, textoRecibido);
              return res.status(200).send('EVENT_RECEIVED');
            }
          }

          // =========================================================
          // RUTA B: FLUJO NORMAL DE CLIENTE
          // =========================================================
          if (!configNegocio.botActivo) {
            console.log(`Bot global pausado para ${phoneId}.`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          const clienteRef = db.collection('clientes').doc(numeroRemitente);
          const clienteData = await registrarOActualizarCliente(clienteRef, nombrePerfil);

          if (clienteData.botPausado) {
            await guardarMensaje(clienteRef, 'user', textoRecibido);
            console.log(`Bot pausado para ${numeroRemitente} (esperando respuesta humana).`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          const historial = await obtenerHistorial(clienteRef, 8);
          await guardarMensaje(clienteRef, 'user', textoRecibido);

          // Inyectar regla de escalación al prompt del negocio
          const promptConReglas = `${configNegocio.systemPrompt}

REGLA ESTRICTA DE ESCALACIÓN:
Si el cliente pide algo que NO sabes, solicita precios especiales/descuentos, requiere una aprobación, soporte técnico específico o pide hablar con un humano/administrador, NO inventes la respuesta.
Responde ÚNICAMENTE iniciando con la etiqueta [ESCALAR] seguida de un resumen breve para el administrador.
Ejemplo: [ESCALAR] El cliente pregunta si podemos hacerle un 15% de descuento por pago anual.`;

          const respuestaIA = await generarRespuestaConMemoria(
            promptConReglas,
            historial,
            textoRecibido
          );

          // ¿La IA decidió escalar a humano?
          if (respuestaIA.trim().startsWith('[ESCALAR]')) {
            const resumenProblema = respuestaIA.replace('[ESCALAR]', '').trim();
            await ejecutarEscalacion(
              phoneId,
              configNegocio,
              clienteRef,
              numeroRemitente,
              nombrePerfil,
              textoRecibido,
              resumenProblema
            );
          } else {
            // Respuesta normal al cliente
            await guardarMensaje(clienteRef, 'model', respuestaIA);
            await enviarMensajeWhatsApp(phoneId, numeroRemitente, respuestaIA);
          }
        }
      }

      return res.status(200).send('EVENT_RECEIVED');

    } catch (error) {
      console.error('Error crítico procesando el webhook:', error);
      return res.status(200).send('EVENT_RECEIVED');
    }
  }

  return res.status(405).json({ error: 'Método no permitido' });
}

// --- LÓGICA DE ESCALACIÓN Y ADMIN ---

async function ejecutarEscalacion(phoneId, configNegocio, clienteRef, numeroCliente, nombreCliente, ultimoMensaje, resumen) {
  // 1. Avisar al cliente y pausar el bot para ese chat
  const mensajeEspera = 'Dame un momento, estoy consultando esto con el equipo para darte una respuesta exacta. Enseguida te confirmo.';
  await clienteRef.update({ botPausado: true });
  await guardarMensaje(clienteRef, 'model', mensajeEspera);
  await enviarMensajeWhatsApp(phoneId, numeroCliente, mensajeEspera);

  if (!configNegocio.adminPhone) {
    console.warn('No hay adminPhone configurado en negocios/' + phoneId);
    return;
  }

  // 2. Notificar al administrador a su WhatsApp personal
  const textoAdmin = `🚨 *Intervención requerida*\n\n` +
    `👤 *Cliente:* ${nombreCliente} (${numeroCliente})\n` +
    `💬 *Dijo:* "${ultimoMensaje}"\n` +
    `📋 *Contexto:* ${resumen}\n\n` +
    `_Responde a este mensaje con la solución y yo se la redacto y envío al cliente._`;

  const adminMessageId = await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, textoAdmin);

  // 3. Guardar la escalación pendiente en Firestore
  await db.collection('escalaciones').add({
    phoneId,
    clienteTelefono: numeroCliente,
    clienteNombre: nombreCliente,
    resumen,
    ultimoMensaje,
    adminMessageId: adminMessageId || null,
    estado: 'pendiente',
    timestamp: admin.firestore.FieldValue.serverTimestamp()
  });
}

async function buscarEscalacionPendiente(phoneId, mensajeCitadoId) {
  const snapshot = await db.collection('escalaciones')
    .where('estado', '==', 'pendiente')
    .get();

  if (snapshot.empty) return null;

  const docs = snapshot.docs
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(d => d.phoneId === phoneId);

  if (docs.length === 0) return null;

  // Prioridad 1: Si el admin citó (respondió directo) un mensaje de alerta específico
  if (mensajeCitadoId) {
    const exacta = docs.find(d => d.adminMessageId === mensajeCitadoId);
    if (exacta) return exacta;
  }

  // Prioridad 2: La escalación pendiente más reciente
  docs.sort((a, b) => (b.timestamp?.toMillis() || 0) - (a.timestamp?.toMillis() || 0));
  return docs[0];
}

async function procesarSolucionAdmin(phoneId, configNegocio, escalacion, instruccionAdmin) {
  const clienteRef = db.collection('clientes').doc(escalacion.clienteTelefono);
  const historial = await obtenerHistorial(clienteRef, 6);

  // 1. Pedir a Gemini que redacte la respuesta profesional basada en tu instrucción
  const promptRedaccion = `${configNegocio.systemPrompt}

TAREA ACTUAL:
El administrador humano te acaba de dar la solución para el cliente "${escalacion.clienteNombre}" sobre el tema: "${escalacion.resumen}".
Instrucción del administrador: "${instruccionAdmin}"

Redacta un mensaje natural, claro y profesional para enviarle directamente al cliente por WhatsApp transmitiendo esta solución. No menciones que eres una IA ni que hablaste con un administrador, responde como parte del equipo.`;

  const respuestaParaCliente = await generarRespuestaConMemoria(
    promptRedaccion,
    historial,
    `Redacta la respuesta para el cliente siguiendo la instrucción: ${instruccionAdmin}`
  );

  // 2. Enviar al cliente, guardar en su historial y reactivar su bot
  await enviarMensajeWhatsApp(phoneId, escalacion.clienteTelefono, respuestaParaCliente);
  await guardarMensaje(clienteRef, 'model', respuestaParaCliente);
  await clienteRef.update({ botPausado: false });

  // 3. Cerrar la escalación en Firestore
  await db.collection('escalaciones').doc(escalacion.id).update({
    estado: 'resuelta',
    instruccionAdmin,
    respuestaEnviada: respuestaParaCliente,
    fecha_resolucion: admin.firestore.FieldValue.serverTimestamp()
  });

  // 4. Confirmar al administrador
  await enviarMensajeWhatsApp(
    phoneId,
    configNegocio.adminPhone,
    `✅ *Enviado a ${escalacion.clienteNombre}:*\n"${respuestaParaCliente}"`
  );
}

// --- FUNCIONES DE FIRESTORE ---

async function obtenerConfigNegocio(phoneId) {
  const doc = await db.collection('negocios').doc(phoneId).get();
  if (doc.exists) return doc.data();
  return {
    botActivo: true,
    systemPrompt: 'Eres un asistente virtual amigable y breve para WhatsApp.'
  };
}

async function registrarOActualizarCliente(clienteRef, nombrePerfil) {
  const doc = await clienteRef.get();
  if (!doc.exists) {
    const nuevoCliente = {
      nombre: nombrePerfil,
      estado: 'activo',
      botPausado: false,
      fecha_registro: admin.firestore.FieldValue.serverTimestamp(),
      ultimo_contacto: admin.firestore.FieldValue.serverTimestamp()
    };
    await clienteRef.set(nuevoCliente);
    return nuevoCliente;
  } else {
    await clienteRef.update({
      ultimo_contacto: admin.firestore.FieldValue.serverTimestamp()
    });
    return doc.data();
  }
}

async function obtenerHistorial(clienteRef, limite = 8) {
  const snapshot = await clienteRef
    .collection('mensajes')
    .orderBy('timestamp', 'desc')
    .limit(limite)
    .get();

  const historial = snapshot.docs.reverse().map(doc => {
    const data = doc.data();
    return {
      role: data.role,
      parts: [{ text: data.text }]
    };
  });

  while (historial.length > 0 && historial[0].role !== 'user') {
    historial.shift();
  }

  return historial;
}

async function guardarMensaje(clienteRef, role, text) {
  await clienteRef.collection('mensajes').add({
    role,
    text,
    timestamp: admin.firestore.FieldValue.serverTimestamp()
  });
}

// --- GENERACIÓN CON MEMORIA Y FALLBACK ---

async function generarRespuestaConMemoria(systemPrompt, historial, textoUsuario) {
  const modelosUnicos = [...new Set(MODELOS_RESPALDO)];

  for (const nombreModelo of modelosUnicos) {
    try {
      const model = genAI.getGenerativeModel({
        model: nombreModelo,
        systemInstruction: systemPrompt
      });

      const chat = model.startChat({ history: historial });
      const result = await chat.sendMessage(textoUsuario);
      const texto = result.response.text();

      if (texto) {
        console.log(`Respondido exitosamente con: ${nombreModelo}`);
        return texto;
      }
    } catch (err) {
      console.warn(`Fallo con ${nombreModelo} (${err.status || err.message}). Probando respaldo...`);
    }
  }

  return 'Hola, en este momento tengo mucha demanda en el sistema. ¿Podrías repetirme tu mensaje en un par de minutos?';
}

// --- UTILIDADES WHATSAPP ---

function normalizarNumero(numero) {
  if (numero.startsWith('521') && numero.length === 13) {
    return '52' + numero.slice(3);
  }
  return numero;
}

async function enviarMensajeWhatsApp(phoneId, numeroDestino, texto) {
  const token = process.env.WHATSAPP_TOKEN;
  const url = `https://graph.facebook.com/v21.0/${phoneId}/messages`;

  const respuesta = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: numeroDestino,
      type: 'text',
      text: { body: texto }
    })
  });

  const data = await respuesta.json();

  if (!respuesta.ok) {
    console.error('Error enviando mensaje a Meta:', data);
    return null;
  }

  console.log(`Mensaje entregado con éxito a ${numeroDestino}.`);
  return data.messages?.[0]?.id || null;
}

async function registrarMensajeUnico(messageId) {
  if (!messageId) return true;
  try {
    // .create() falla automáticamente si el documento ya existe
    await db.collection('mensajes_procesados').doc(messageId).create({
      procesado_en: admin.firestore.FieldValue.serverTimestamp()
    });
    return true;
  } catch (error) {
    // Código 6 en gRPC/Firestore = ALREADY_EXISTS
    if (error.code === 6 || error.message?.includes('ALREADY_EXISTS')) {
      return false;
    }
    console.error('Error verificando duplicado:', error);
    return true;
  }
}
