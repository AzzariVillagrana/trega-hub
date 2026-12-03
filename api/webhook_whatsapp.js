import { GoogleGenerativeAI } from '@google/generative-ai';
import admin from 'firebase-admin';
import {
  normalizarNumero,
  descargarMediaWhatsApp,
  enviarMensajeWhatsApp,
  enviarPlantillaEscalacion
} from '../lib/whatsapp.js';
import {
  enviarMenuPrincipal,
  procesarOpcionMenuAdmin,
  procesarPasoGuiadoAdmin
} from '../lib/admin_menu.js';
import {
  enviarMenuCliente,
  procesarOpcionCliente,
  procesarPasoGuiadoCliente
} from '../lib/client_portal.js';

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
            const textoLower = (entrada.textoHistorial || '').trim().toLowerCase();

            // A1. Toque en botón o lista del menú jerárquico
            if (tipo === 'interactive' && entrada.opcionId) {
              await procesarOpcionMenuAdmin(db, admin, phoneId, configNegocio, entrada.opcionId);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A2. Abrir menú principal
            if (tipo === 'text' && ['menu', 'menú', '/menu', '/menú', 'panel', '/ayuda'].includes(textoLower)) {
              await db.collection('negocios').doc(phoneId).update({ adminState: null });
              await enviarMenuPrincipal(phoneId, configNegocio);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A3. Cancelar flujo guiado
            if (tipo === 'text' && ['cancelar', '/cancelar'].includes(textoLower)) {
              await db.collection('negocios').doc(phoneId).update({ adminState: null });
              await enviarMenuPrincipal(phoneId, configNegocio);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A4. Respuesta a un paso guiado activo
            if (configNegocio.adminState && tipo === 'text') {
              await procesarPasoGuiadoAdmin(db, admin, phoneId, configNegocio, entrada.textoHistorial);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A5. Respuesta a una escalación pendiente (texto o nota de voz)
            const escalacion = await buscarEscalacionPendiente(phoneId, mensajeCitadoId);
            if (escalacion) {
              await procesarSolucionAdmin(phoneId, configNegocio, escalacion, entrada);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A6. Si el admin escribe cualquier otra cosa sin escalaciones pendientes, abrir el panel
            await enviarMenuPrincipal(phoneId, configNegocio);
            return res.status(200).send('EVENT_RECEIVED');
          }

          // =========================================================
          // RUTA B: FLUJO NORMAL DE CLIENTE
          // =========================================================
          if (!configNegocio.botActivo) {
            console.log(`Bot global pausado para ${phoneId}.`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          const clienteRef = db.collection('clientes').doc(numeroRemitente);
          const clienteData = await registrarOActualizarCliente(clienteRef, nombrePerfil, mensaje.id);

          // B1. Portal de Autogestión del Cliente (Botones, Listas y Flujos Guiados)
          const textoCliLower = (entrada.textoHistorial || '').trim().toLowerCase();

          if (tipo === 'interactive' && entrada.opcionId && entrada.opcionId.startsWith('c_')) {
            await procesarOpcionCliente(db, admin, phoneId, configNegocio, clienteRef, numeroRemitente, clienteData, entrada.opcionId);
            return res.status(200).send('EVENT_RECEIVED');
          }

          if (
            tipo === 'text' &&
            (['mi cuenta', 'contratar', 'portal', 'gestionar', 'menu', 'menú'].includes(textoCliLower) ||
              textoCliLower.includes('quiero contratar'))
          ) {
            await clienteRef.update({ clientState: null });
            await enviarMenuCliente(phoneId, numeroRemitente, clienteData);
            return res.status(200).send('EVENT_RECEIVED');
          }

          if (clienteData.clientState && tipo === 'text') {
            if (['cancelar', '/cancelar'].includes(textoCliLower)) {
              await clienteRef.update({ clientState: null });
              await enviarMensajeWhatsApp(phoneId, numeroRemitente, '❌ Operación cancelada. Escribe *mi cuenta* cuando quieras volver.');
              return res.status(200).send('EVENT_RECEIVED');
            }
            await procesarPasoGuiadoCliente(db, admin, phoneId, configNegocio, clienteRef, numeroRemitente, clienteData, entrada.textoHistorial);
            return res.status(200).send('EVENT_RECEIVED');
          }

          if (clienteData.botPausado) {
            await guardarMensaje(clienteRef, 'user', entrada.textoHistorial);
            console.log(`Bot pausado para ${numeroRemitente} (esperando respuesta humana).`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          const historial = await obtenerHistorial(clienteRef, 8);
          await guardarMensaje(clienteRef, 'user', entrada.textoHistorial);

          const bloqueConocimiento = configNegocio.baseConocimiento
            ? `\n\nINFORMACIÓN OFICIAL DEL NEGOCIO (CATÁLOGO, PRECIOS Y FAQS):\n${configNegocio.baseConocimiento}`
            : '';

          const dpActual = clienteData.datosPrimarios || {};
          const faltantes = ['nombreContacto', 'negocio', 'giro', 'ciudad', 'contactoPrevio']
            .filter(k => dpActual[k] === undefined || dpActual[k] === null || dpActual[k] === '');

          const bloqueEstadoCRM = `\n\nESTADO ACTUAL DEL CLIENTE EN BASE DE DATOS:
- Datos YA guardados: ${JSON.stringify(dpActual)}
- Datos que FALTAN por recabar: ${faltantes.length > 0 ? faltantes.join(', ') : 'NINGUNO (Perfil completo)'}`;

          const promptConReglas = `${configNegocio.systemPrompt}${bloqueConocimiento}${bloqueEstadoCRM}

FLUJO OBLIGATORIO DE ATENCIÓN Y VENTAS:
1. PERFILAMIENTO UNO A UNO: Revisa "Datos que FALTAN por recabar". Pide SOLO UN DATO POR MENSAJE de forma natural y conversacional (nunca mandes listas numeradas pidiendo 3 o 4 datos a la vez). Nunca vuelvas a pedir un dato que ya esté en "Datos YA guardados".
2. FILTRO DE CONTACTO PREVIO: Cuando ya tengas nombreContacto, negocio, giro y ciudad, pregunta únicamente si ya había platicado personalmente con Azzari sobre algún acuerdo o tarifa especial.
   - SI DICE QUE SÍ: No des precios regulares. Di que vas a validar su acuerdo preferencial y usa [ESCALAR] con sus datos.
   - SI DICE QUE NO: Presenta la tarifa regular de la información oficial y tiempos de entrega (menú digital en 24–48 h, acrílicos físicos en 5 a 7 días hábiles).
3. CIERRE AUTOMÁTICO: Si el cliente acepta contratar, pagar o activar, NO lo escales. Responde breve indicando que toque el botón de abajo (NUNCA digas "haz clic en el enlace") y agrega EXACTAMENTE al final: [ABRIR_PORTAL]

REGLAS DE FORMATO WHATSAPP:
- Usa SOLO un asterisco para negritas (*texto*). NUNCA uses doble asterisco (**).
- Sé breve y directo.

OBLIGATORIO — GUARDADO EN BASE DE DATOS (OCULTO PARA EL CLIENTE):
Si en el último mensaje del cliente hay CUALQUIER dato nuevo (nombreContacto, negocio, giro, ciudad, mesas, interes o contactoPrevio como true/false), DEBES agregar EXACTAMENTE al final de tu respuesta esta etiqueta en una sola línea:
[LEAD:{"negocio":"El Ostionero"}]
(Incluye SOLO los campos nuevos detectados en este mensaje).

REGLA ESTRICTA DE ESCALACIÓN:
Usa [ESCALAR] únicamente si: (a) confirma que ya acordó tarifa especial con Azzari, (b) pide descuentos o más de 20 mesas, o (c) soporte técnico complejo.`;

          const respuestaCruda = await generarRespuestaConMemoria(
            promptConReglas,
            historial,
            entrada.partesGemini
          );

          // Guardar datos detectados inmediatamente en Firestore
          const respuestaIA = await extraerYGuardarLead(clienteRef, respuestaCruda);

          // CANDADO ANTI-RÁFAGAS: Si el cliente mandó otro mensaje mientras Gemini pensaba, cancelar este envío viejo
          const docReciente = await clienteRef.get();
          if (docReciente.data()?.ultimoMsgId !== mensaje.id) {
            console.log(`Respuesta obsoleta descartada para ${numeroRemitente} (llegó un mensaje más reciente).`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          if (respuestaIA.includes('[ESCALAR]')) {
            const [textoAntes, ...restoEscalar] = respuestaIA.split('[ESCALAR]');
            const mensajeLimpioCliente = textoAntes.trim();
            const resumenProblema = restoEscalar.join('[ESCALAR]').trim() || 'Requiere atención humana.';

            await ejecutarEscalacion(
              phoneId,
              configNegocio,
              clienteRef,
              numeroRemitente,
              nombrePerfil,
              entrada.textoHistorial,
              resumenProblema,
              mensajeLimpioCliente
            );
          } else {
            const abrirPortal = respuestaIA.includes('[ABRIR_PORTAL]');
            const textoFinal = respuestaIA.replace(/\[ABRIR_PORTAL\]/g, '').trim();

            if (textoFinal) {
              await guardarMensaje(clienteRef, 'model', textoFinal);
              await enviarMensajeWhatsApp(phoneId, numeroRemitente, textoFinal);
            }

            if (abrirPortal) {
              // Recargar datos frescos de Firestore antes de abrir el portal
              const clienteFresco = (await clienteRef.get()).data();
              await enviarMenuCliente(phoneId, numeroRemitente, clienteFresco);
            }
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

// --- PROCESAMIENTO MULTIMODAL ---

async function procesarEntradaMensaje(mensaje) {
  if (mensaje.type === 'text') {
    const texto = mensaje.text.body.trim();
    return { textoHistorial: texto, partesGemini: texto };
  }

  if (mensaje.type === 'interactive') {
    const reply = mensaje.interactive?.list_reply || mensaje.interactive?.button_reply;
    if (!reply) return null;
    return {
      opcionId: reply.id,
      textoHistorial: reply.title || reply.id,
      partesGemini: reply.title || reply.id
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

// --- ESCALACIÓN Y SOLUCIÓN ---

async function ejecutarEscalacion(phoneId, configNegocio, clienteRef, numeroCliente, nombreCliente, ultimoMensaje, resumen, mensajePrevio = '') {
  const mensajeParaCliente = mensajePrevio || 'Dame un momento, estoy consultando esto con el equipo para darte una respuesta exacta. Enseguida te confirmo.';
  await clienteRef.update({ botPausado: true });
  await guardarMensaje(clienteRef, 'model', mensajeParaCliente);
  await enviarMensajeWhatsApp(phoneId, numeroCliente, mensajeParaCliente);

  if (!configNegocio.adminPhone) return;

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
  const snapshot = await db.collection('escalaciones').where('estado', '==', 'pendiente').get();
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

  const respuestaParaCliente = await generarRespuestaConMemoria(promptRedaccion, historial, contenidoInstruccion);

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

// --- FIRESTORE Y GEMINI ---

async function registrarMensajeUnico(messageId) {
  if (!messageId) return true;
  try {
    await db.collection('mensajes_procesados').doc(messageId).create({
      procesado_en: admin.firestore.FieldValue.serverTimestamp()
    });
    return true;
  } catch (error) {
    if (error.code === 6 || error.message?.includes('ALREADY_EXISTS')) return false;
    return true;
  }
}

async function obtenerConfigNegocio(phoneId) {
  const doc = await db.collection('negocios').doc(phoneId).get();
  if (doc.exists) return doc.data();
  return { botActivo: true, systemPrompt: 'Eres un asistente virtual amigable y breve para WhatsApp.' };
}

async function registrarOActualizarCliente(clienteRef, nombrePerfil, mensajeId) {
  const doc = await clienteRef.get();
  if (!doc.exists) {
    const nuevoCliente = {
      nombre: nombrePerfil,
      estado: 'activo',
      botPausado: false,
      ultimoMsgId: mensajeId,
      fecha_registro: admin.firestore.FieldValue.serverTimestamp(),
      ultimo_contacto: admin.firestore.FieldValue.serverTimestamp()
    };
    await clienteRef.set(nuevoCliente);
    return nuevoCliente;
  } else {
    await clienteRef.update({
      ultimoMsgId: mensajeId,
      ultimo_contacto: admin.firestore.FieldValue.serverTimestamp()
    });
    return { ...doc.data(), ultimoMsgId: mensajeId };
  }
}

async function obtenerHistorial(clienteRef, limite = 8) {
  const snapshot = await clienteRef.collection('mensajes').orderBy('timestamp', 'desc').limit(limite).get();
  const historial = snapshot.docs.reverse().map(doc => ({
    role: doc.data().role,
    parts: [{ text: doc.data().text }]
  }));
  while (historial.length > 0 && historial[0].role !== 'user') historial.shift();
  return historial;
}

async function guardarMensaje(clienteRef, role, text) {
  await clienteRef.collection('mensajes').add({
    role,
    text,
    timestamp: admin.firestore.FieldValue.serverTimestamp()
  });
}

async function extraerYGuardarLead(clienteRef, textoRespuesta) {
  const regex = /\[LEAD:(\{[\s\S]*?\})\]/g;
  const match = regex.exec(textoRespuesta);
  if (!match) return textoRespuesta;

  try {
    const datosNuevos = JSON.parse(match[1]);
    const actualizacion = {
      esLead: true,
      lead_actualizado: admin.firestore.FieldValue.serverTimestamp()
    };

    const camposPrimarios = ['nombreContacto', 'negocio', 'giro', 'ciudad', 'correo', 'direccion', 'contactoPrevio'];

    for (const [clave, valor] of Object.entries(datosNuevos)) {
      if (valor !== null && valor !== undefined && valor !== '') {
        actualizacion[`lead.${clave}`] = valor;
        if (camposPrimarios.includes(clave)) {
          actualizacion[`datosPrimarios.${clave}`] = valor;
        }
      }
    }
    await clienteRef.update(actualizacion);
  } catch (err) {
    console.warn('No se pudo parsear [LEAD]:', err.message);
  }

  return textoRespuesta.replace(/\[LEAD:\{[\s\S]*?\}\]/g, '').trim();
}

async function generarRespuestaConMemoria(systemPrompt, historial, contenidoUsuario) {
  const modelosUnicos = [...new Set(MODELOS_RESPALDO)];

  for (const nombreModelo of modelosUnicos) {
    try {
      const model = genAI.getGenerativeModel({ model: nombreModelo, systemInstruction: systemPrompt });
      const chat = model.startChat({ history: historial });
      const result = await chat.sendMessage(contenidoUsuario);
      const texto = result.response.text();
      if (texto) return texto;
    } catch (err) {
      console.warn(`Fallo con ${nombreModelo} (${err.status || err.message}). Probando respaldo...`);
    }
  }

  return 'Hola, en este momento tengo mucha demanda en el sistema. ¿Podrías repetirme tu mensaje en un par de minutos?';
}
