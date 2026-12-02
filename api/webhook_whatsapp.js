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

        if (messages && messages[0]) {
          const mensaje = messages[0];
          const tipo = mensaje.type;

          // Ignorar reacciones o eventos de sistema
          if (tipo === 'reaction' || tipo === 'system') {
            return res.status(200).send('EVENT_RECEIVED');
          }

          // CANDADO ANTI-DUPLICADOS
          const esNuevo = await registrarMensajeUnico(mensaje.id);
          if (!esNuevo) {
            console.log(`Mensaje duplicado ignorado: ${mensaje.id}`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          const numeroRemitente = normalizarNumero(mensaje.from);
          const nombrePerfil = value?.contacts?.[0]?.profile?.name || 'Cliente WhatsApp';
          const mensajeCitadoId = mensaje.context?.id || null;

          // Procesar entrada (texto, audio o imagen)
          const entrada = await procesarEntradaMensaje(mensaje);

          if (!entrada) {
            await enviarMensajeWhatsApp(
              phoneId,
              numeroRemitente,
              'Por el momento solo puedo procesar mensajes de texto, notas de voz e imágenes. ¿Me lo podrías enviar en alguno de esos formatos?'
            );
            return res.status(200).send('EVENT_RECEIVED');
          }

          console.log(`Recibido de ${numeroRemitente} (${tipo}): ${entrada.textoHistorial}`);

          const configNegocio = await obtenerConfigNegocio(phoneId);

          // =========================================================
          // RUTA A: PANEL DE ADMINISTRADOR POR WHATSAPP
          // =========================================================
          if (configNegocio.adminPhone && numeroRemitente === configNegocio.adminPhone) {
            // A1. Comandos de control (/estado, /pausar, /activar, /pendientes, /ayuda)
            if (tipo === 'text' && entrada.textoHistorial.startsWith('/')) {
              await procesarComandoAdmin(phoneId, configNegocio, entrada.textoHistorial);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A2. Respuesta a una escalación pendiente (soporta texto o nota de voz)
            const escalacion = await buscarEscalacionPendiente(phoneId, mensajeCitadoId);
            if (escalacion) {
              await procesarSolucionAdmin(phoneId, configNegocio, escalacion, entrada);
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
            await guardarMensaje(clienteRef, 'user', entrada.textoHistorial);
            console.log(`Bot pausado para ${numeroRemitente} (esperando respuesta humana).`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          const historial = await obtenerHistorial(clienteRef, 8);
          await guardarMensaje(clienteRef, 'user', entrada.textoHistorial);

          const promptConReglas = `${configNegocio.systemPrompt}

REGLA ESTRICTA DE ESCALACIÓN:
Si el cliente pide algo que NO sabes, solicita precios especiales/descuentos, requiere una aprobación, soporte técnico específico o pide hablar con un humano/administrador, NO inventes la respuesta.
Responde ÚNICAMENTE iniciando con la etiqueta [ESCALAR] seguida de un resumen breve para el administrador.
Ejemplo: [ESCALAR] El cliente pregunta si podemos hacerle un 15% de descuento por pago anual.`;

          const respuestaIA = await generarRespuestaConMemoria(
            promptConReglas,
            historial,
            entrada.partesGemini
          );

          if (respuestaIA.trim().startsWith('[ESCALAR]')) {
            const resumenProblema = respuestaIA.replace('[ESCALAR]', '').trim();
            await ejecutarEscalacion(
              phoneId,
              configNegocio,
              clienteRef,
              numeroRemitente,
              nombrePerfil,
              entrada.textoHistorial,
              resumenProblema
            );
          } else {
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

// --- PROCESAMIENTO MULTIMODAL (TEXTO, AUDIO, IMAGEN) ---

async function procesarEntradaMensaje(mensaje) {
  if (mensaje.type === 'text') {
    const texto = mensaje.text.body.trim();
    return {
      textoHistorial: texto,
      partesGemini: texto
    };
  }

  if (mensaje.type === 'audio') {
    const media = await descargarMediaWhatsApp(mensaje.audio.id);
    if (!media) return null;
    return {
      textoHistorial: '[Nota de voz]',
      partesGemini: [
        { text: 'El usuario envió esta nota de voz. Escúchala y responde directamente a lo que dice.' },
        { inlineData: { data: media.base64, mimeType: media.mimeType } }
      ]
    };
  }

  if (mensaje.type === 'image') {
    const media = await descargarMediaWhatsApp(mensaje.image.id);
    if (!media) return null;
    const caption = mensaje.image.caption?.trim() || '';
    return {
      textoHistorial: caption ? `[Imagen] ${caption}` : '[Imagen]',
      partesGemini: [
        { text: caption || 'El usuario envió esta imagen. Analízala y responde de forma útil.' },
        { inlineData: { data: media.base64, mimeType: media.mimeType } }
      ]
    };
  }

  return null;
}

async function descargarMediaWhatsApp(mediaId) {
  const token = process.env.WHATSAPP_TOKEN;

  // 1. Obtener la URL temporal del archivo
  const metaRes = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!metaRes.ok) {
    console.error('Error obteniendo URL de media:', await metaRes.text());
    return null;
  }
  const metaData = await metaRes.json();

  // 2. Descargar el binario y convertir a base64
  const fileRes = await fetch(metaData.url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!fileRes.ok) {
    console.error('Error descargando archivo de media:', fileRes.status);
    return null;
  }

  const arrayBuffer = await fileRes.arrayBuffer();
  const base64 = Buffer.from(arrayBuffer).toString('base64');
  // Limpiar parámetros extra como "; codecs=opus" para compatibilidad con Gemini
  const mimeType = (metaData.mime_type || 'audio/ogg').split(';')[0].trim();

  return { base64, mimeType };
}

// --- COMANDOS DE ADMINISTRADOR ---

async function procesarComandoAdmin(phoneId, configNegocio, texto) {
  const comando = texto.split(' ')[0].toLowerCase();
  const negocioRef = db.collection('negocios').doc(phoneId);

  if (comando === '/pausar') {
    await negocioRef.update({ botActivo: false });
    await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '⏸️ *Bot pausado globalmente.* Ningún cliente recibirá respuestas automáticas hasta que envíes /activar.');
    return;
  }

  if (comando === '/activar') {
    await negocioRef.update({ botActivo: true });
    await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '▶️ *Bot activado.* Trega está respondiendo automáticamente.');
    return;
  }

  if (comando === '/estado') {
    const pendientesSnap = await db.collection('escalaciones')
      .where('estado', '==', 'pendiente')
      .get();
    const pendientes = pendientesSnap.docs.filter(d => d.data().phoneId === phoneId).length;
    const estadoBot = configNegocio.botActivo ? '🟢 Activo' : '🔴 Pausado';

    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `📊 *Estado de Trega*\n\n• Bot global: ${estadoBot}\n• Escalaciones pendientes: ${pendientes}`
    );
    return;
  }

  if (comando === '/pendientes') {
    const snapshot = await db.collection('escalaciones')
      .where('estado', '==', 'pendiente')
      .get();
    const docs = snapshot.docs
      .map(d => d.data())
      .filter(d => d.phoneId === phoneId);

    if (docs.length === 0) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '✅ No tienes escalaciones pendientes.');
      return;
    }

    const lista = docs.map((d, i) => `${i + 1}. *${d.clienteNombre}* (${d.clienteTelefono})\n   _${d.resumen}_`).join('\n\n');
    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `📋 *Escalaciones pendientes (${docs.length}):*\n\n${lista}\n\n_Cita el mensaje de alerta o responde directo (con texto o nota de voz) para atender la más reciente._`
    );
    return;
  }

  await enviarMensajeWhatsApp(
    phoneId,
    configNegocio.adminPhone,
    `🛠️ *Comandos de Administrador*\n\n• */estado* — Ver estado del bot y pendientes\n• */pendientes* — Listar clientes esperando respuesta\n• */pausar* — Apagar el bot globalmente\n• */activar* — Encender el bot globalmente`
  );
}

// --- LÓGICA DE ESCALACIÓN Y ADMIN ---

async function ejecutarEscalacion(phoneId, configNegocio, clienteRef, numeroCliente, nombreCliente, ultimoMensaje, resumen) {
  const mensajeEspera = 'Dame un momento, estoy consultando esto con el equipo para darte una respuesta exacta. Enseguida te confirmo.';
  await clienteRef.update({ botPausado: true });
  await guardarMensaje(clienteRef, 'model', mensajeEspera);
  await enviarMensajeWhatsApp(phoneId, numeroCliente, mensajeEspera);

  if (!configNegocio.adminPhone) {
    console.warn('No hay adminPhone configurado en negocios/' + phoneId);
    return;
  }

  let adminMessageId = await enviarPlantillaEscalacion(
    phoneId,
    configNegocio.adminPhone,
    `${nombreCliente} (${numeroCliente})`,
    ultimoMensaje,
    resumen
  );

  if (!adminMessageId) {
    const textoAdmin = `🚨 *Intervención requerida*\n\n` +
      `👤 *Cliente:* ${nombreCliente} (${numeroCliente})\n` +
      `💬 *Dijo:* "${ultimoMensaje}"\n` +
      `📋 *Contexto:* ${resumen}\n\n` +
      `_Responde a este mensaje (con texto o nota de voz) con la solución y yo se la redacto y envío al cliente._`;

    adminMessageId = await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, textoAdmin);
  }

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

  if (mensajeCitadoId) {
    const exacta = docs.find(d => d.adminMessageId === mensajeCitadoId);
    if (exacta) return exacta;
  }

  docs.sort((a, b) => (b.timestamp?.toMillis() || 0) - (a.timestamp?.toMillis() || 0));
  return docs[0];
}

async function procesarSolucionAdmin(phoneId, configNegocio, escalacion, entradaAdmin) {
  const clienteRef = db.collection('clientes').doc(escalacion.clienteTelefono);
  const historial = await obtenerHistorial(clienteRef, 6);

  const promptRedaccion = `${configNegocio.systemPrompt}

TAREA ACTUAL:
El administrador humano te acaba de dar la solución (por texto o nota de voz) para el cliente "${escalacion.clienteNombre}" sobre el tema: "${escalacion.resumen}".
Redacta un mensaje natural, claro y profesional para enviarle directamente al cliente por WhatsApp transmitiendo esta solución. No menciones que eres una IA ni que hablaste con un administrador, responde como parte del equipo.`;

  const contenidoInstruccion = typeof entradaAdmin.partesGemini === 'string'
    ? `Redacta la respuesta para el cliente siguiendo esta instrucción del administrador: ${entradaAdmin.partesGemini}`
    : [
        { text: 'Escucha o analiza la instrucción del administrador y redacta la respuesta profesional para el cliente:' },
        ...entradaAdmin.partesGemini.filter(p => p.inlineData)
      ];

  const respuestaParaCliente = await generarRespuestaConMemoria(
    promptRedaccion,
    historial,
    contenidoInstruccion
  );

  await enviarMensajeWhatsApp(phoneId, escalacion.clienteTelefono, respuestaParaCliente);
  await guardarMensaje(clienteRef, 'model', respuestaParaCliente);
  await clienteRef.update({ botPausado: false });

  await db.collection('escalaciones').doc(escalacion.id).update({
    estado: 'resuelta',
    instruccionAdmin: entradaAdmin.textoHistorial,
    respuestaEnviada: respuestaParaCliente,
    fecha_resolucion: admin.firestore.FieldValue.serverTimestamp()
  });

  await enviarMensajeWhatsApp(
    phoneId,
    configNegocio.adminPhone,
    `✅ *Enviado a ${escalacion.clienteNombre}:*\n"${respuestaParaCliente}"`
  );
}

// --- FUNCIONES DE FIRESTORE ---

async function registrarMensajeUnico(messageId) {
  if (!messageId) return true;
  try {
    await db.collection('mensajes_procesados').doc(messageId).create({
      procesado_en: admin.firestore.FieldValue.serverTimestamp()
    });
    return true;
  } catch (error) {
    if (error.code === 6 || error.message?.includes('ALREADY_EXISTS')) {
      return false;
    }
    console.error('Error verificando duplicado:', error);
    return true;
  }
}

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

async function generarRespuestaConMemoria(systemPrompt, historial, contenidoUsuario) {
  const modelosUnicos = [...new Set(MODELOS_RESPALDO)];

  for (const nombreModelo of modelosUnicos) {
    try {
      const model = genAI.getGenerativeModel({
        model: nombreModelo,
        systemInstruction: systemPrompt
      });

      const chat = model.startChat({ history: historial });
      const result = await chat.sendMessage(contenidoUsuario);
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

function limpiarParametroPlantilla(texto) {
  return String(texto || '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 900);
}

async function enviarPlantillaEscalacion(phoneId, numeroDestino, cliente, mensaje, contexto) {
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
      type: 'template',
      template: {
        name: 'alerta_escalacion',
        language: { code: 'es_MX' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: limpiarParametroPlantilla(cliente) },
              { type: 'text', text: limpiarParametroPlantilla(mensaje) },
              { type: 'text', text: limpiarParametroPlantilla(contexto) }
            ]
          }
        ]
      }
    })
  });

  const data = await respuesta.json();

  if (!respuesta.ok) {
    console.warn('No se pudo enviar plantilla (se usará texto normal):', data?.error?.message || data);
    return null;
  }

  console.log(`Plantilla alerta_escalacion enviada con éxito a ${numeroDestino}.`);
  return data.messages?.[0]?.id || null;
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
