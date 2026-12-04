import { GoogleGenerativeAI } from '@google/generative-ai';
import admin from 'firebase-admin';
import {
  normalizarNumero,
  descargarMediaWhatsApp,
  enviarMensajeWhatsApp,
  enviarBotonesWhatsApp
} from '../lib/whatsapp.js';
import {
  enviarMenuPrincipal,
  procesarOpcionMenuAdmin,
  procesarPasoGuiadoAdmin
} from '../lib/admin_menu.js';
import {
  enviarMenuCliente,
  iniciarContratacionDirecta,
  procesarOpcionCliente,
  procesarPasoGuiadoCliente
} from '../lib/client_portal.js';
import {
  obtenerServicios,
  formatearCatalogoParaIA,
  notificarOEncolarAdmin
} from '../lib/services.js';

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
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === process.env.WEBHOOK_VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).json({ error: 'Token incorrecto' });
  }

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
          // RUTA A: PANEL DE ADMINISTRADOR + MODO ENFOQUE
          // =========================================================
          if (configNegocio.adminPhone && numeroRemitente === configNegocio.adminPhone) {
            const textoLower = (entrada.textoHistorial || '').trim().toLowerCase();

            // A1. Botones / Listas del menú admin
            if (tipo === 'interactive' && entrada.opcionId) {
              await procesarOpcionMenuAdmin(db, admin, phoneId, configNegocio, entrada.opcionId);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A2. Comandos globales (salen de cualquier flujo o enfoque)
            if (tipo === 'text' && ['menu', 'menú', '/menu', '/menú', 'panel', '/ayuda', 'cancelar', '/cancelar'].includes(textoLower)) {
              await db.collection('negocios').doc(phoneId).update({ adminState: null, adminFocus: null });
              await enviarMenuPrincipal(phoneId, configNegocio, db);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A3. MODO ENFOQUE ACTIVO (Resolviendo un cliente específico de la cola)
            if (configNegocio.adminFocus && (tipo === 'text' || tipo === 'audio')) {
              await procesarRespuestaEnfoqueAdmin(phoneId, configNegocio, configNegocio.adminFocus, entrada);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A4. Paso guiado de edición (tarifas, hardware, etc.)
            if (configNegocio.adminState && tipo === 'text') {
              await procesarPasoGuiadoAdmin(db, admin, phoneId, configNegocio, entrada.textoHistorial);
              return res.status(200).send('EVENT_RECEIVED');
            }

            // A5. Cualquier otro mensaje del admin -> Abrir Panel con contador de pendientes
            await enviarMenuPrincipal(phoneId, configNegocio, db);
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

          // B1. Portal de Autogestión del Cliente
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
            await enviarMenuCliente(db, phoneId, numeroRemitente, clienteData);
            return res.status(200).send('EVENT_RECEIVED');
          }

          if (clienteData.clientState && (tipo === 'text' || tipo === 'image')) {
            if (tipo === 'text' && ['cancelar', '/cancelar'].includes(textoCliLower)) {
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

          // B2. Preparar contexto completo para Gemini (Fuente Única de Servicios + CRM)
          const contratoActual = clienteData.servicios?.menu_nfc || clienteData.contrato || null;
          const estadoContrato = contratoActual ? contratoActual.estado : 'sin_contrato';

          const historial = await obtenerHistorial(clienteRef, 8);
          await guardarMensaje(clienteRef, 'user', entrada.textoHistorial);

          const serviciosActivos = await obtenerServicios(db, true);
          const bloqueServicios = `\n\nCATÁLOGO OFICIAL DE SERVICIOS Y TARIFAS (FUENTE ÚNICA):\n${formatearCatalogoParaIA(serviciosActivos)}`;
          const bloqueExtras = configNegocio.baseConocimiento
            ? `\n\nNOTAS Y FAQS ADICIONALES:\n${configNegocio.baseConocimiento}`
            : '';

          const dpActual = clienteData.datosPrimarios || {};
          const faltantes = ['nombreContacto', 'negocio', 'giro', 'ciudad', 'contactoPrevio']
            .filter(k => dpActual[k] === undefined || dpActual[k] === null || dpActual[k] === '');

          const bloqueEstadoCRM = `\n\nESTADO ACTUAL DEL CLIENTE EN BASE DE DATOS:
- Datos YA guardados: ${JSON.stringify(dpActual)}
- Datos que FALTAN por recabar: ${faltantes.length > 0 ? faltantes.join(', ') : 'NINGUNO (Perfil completo)'}
- Estado del contrato actual: ${estadoContrato}
(IMPORTANTE: Si el estado es "activo", el cliente YA PAGÓ. NUNCA le vuelvas a cobrar ni uses ABRIR_PORTAL; solo atiéndelo y recuérdale que puede escribir "mi cuenta" para gestionar su servicio).`;

          const promptConReglas = `${configNegocio.systemPrompt}${bloqueServicios}${bloqueExtras}${bloqueEstadoCRM}

FLUJO OBLIGATORIO DE ATENCIÓN Y TRANSPARENCIA:
1. PERFILAMIENTO UNO A UNO: Revisa "Datos que FALTAN por recabar". Pide SOLO UN DATO POR MENSAJE de forma natural. Nunca vuelvas a pedir un dato ya guardado.
2. FILTRO DE PRIMER CONTACTO (SUTIL): Cuando tengas nombreContacto, negocio, giro y ciudad, pregunta de forma amable y natural si es la primera vez que tiene contacto con nosotros o si ya había platicado personalmente con Azzari. (NUNCA menciones las palabras "descuento", "tarifa especial" ni "negociación").
  - SI DICE QUE YA HABLÓ CON AZZARI: No des precios aún. Dile que vas a revisar el seguimiento de su plática con Azzari para darle continuidad y pon "accion": "ESCALAR" con sus datos.
  - SI ES SU PRIMER CONTACTO: Presenta con TOTAL TRANSPARENCIA los paquetes, opción a la medida (si aplica), esquema de cobro, beneficios/justificaciones, condiciones y tiempos de entrega del CATÁLOGO OFICIAL. NUNCA inventes pruebas gratis ni descuentos.
3. CIERRE AUTOMÁTICO: Si el cliente aún NO tiene contrato activo y elige un paquete o dice que quiere contratar, guarda el nombre del paquete en "datosNuevos.interes", pon "accion": "ABRIR_PORTAL" y en "respuesta" da una confirmación muy breve (ej. "¡Excelente elección! Vamos a configurar tu paquete.") SIN decir "toca el botón de abajo" ni "haz clic en el enlace".

REGLAS DE FORMATO WHATSAPP:
- Usa SOLO un asterisco para negritas (*texto*). NUNCA uses doble asterisco (**).
- Sé breve, claro y directo.

FORMATO DE SALIDA OBLIGATORIO (JSON ESTRICTO):
Responde ÚNICAMENTE con un objeto JSON válido:
{
  "respuesta": "Tu mensaje limpio para el cliente por WhatsApp",
  "datosNuevos": {
    "nombreContacto": null,
    "negocio": null,
    "giro": null,
    "ciudad": null,
    "mesas": null,
    "interes": null,
    "contactoPrevio": null
  },
  "accion": "NINGUNA",
  "resumenEscalar": ""
}
Reglas del JSON:
- En "datosNuevos", llena SOLO los campos nuevos del último mensaje (deja el resto en null). Para "contactoPrevio" usa true o false solo si respondió esa pregunta.
- "accion" solo puede ser: "NINGUNA", "ABRIR_PORTAL" o "ESCALAR".
- Usa "ESCALAR" únicamente si ya acordó tarifa especial con Azzari, pide descuentos especiales, más de 20 mesas o soporte complejo.`;

          const respuestaCruda = await generarRespuestaConMemoria(
            promptConReglas,
            historial,
            entrada.partesGemini,
            true
          );

          const parsed = parsearRespuestaIA(respuestaCruda);

          if (parsed.datosNuevos && Object.keys(parsed.datosNuevos).length > 0) {
            await guardarDatosLead(clienteRef, parsed.datosNuevos);
          }

          // CANDADO ANTI-RÁFAGAS
          const docReciente = await clienteRef.get();
          if (docReciente.data()?.ultimoMsgId !== mensaje.id) {
            console.log(`Respuesta obsoleta descartada para ${numeroRemitente}.`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          if (parsed.accion === 'ESCALAR') {
            await ejecutarEscalacion(
              phoneId,
              configNegocio,
              clienteRef,
              numeroRemitente,
              nombrePerfil,
              entrada.textoHistorial,
              parsed.resumenEscalar || 'Requiere atención humana.',
              parsed.respuesta
            );
          } else {
            if (parsed.respuesta) {
              await guardarMensaje(clienteRef, 'model', parsed.respuesta);
              await enviarMensajeWhatsApp(phoneId, numeroRemitente, parsed.respuesta);
            }

            if (parsed.accion === 'ABRIR_PORTAL') {
              const clienteFresco = (await clienteRef.get()).data() || {};
              await iniciarContratacionDirecta(db, phoneId, numeroRemitente, clienteRef, clienteFresco);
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

// =========================================================
// MODO ENFOQUE: RESOLVER UN CLIENTE SIN CRUZAR CONTEXTOS
// =========================================================
async function procesarRespuestaEnfoqueAdmin(phoneId, configNegocio, focus, entradaAdmin) {
  const clienteRef = db.collection('clientes').doc(focus.clienteTelefono);
  const historial = await obtenerHistorial(clienteRef, 6);

  const promptRedaccion = `${configNegocio.systemPrompt}

TAREA ACTUAL:
El administrador humano te acaba de dar la solución (por texto o nota de voz) para el cliente "${focus.titulo}" sobre el tema: "${focus.resumen}".
Redacta un mensaje natural, claro y profesional para enviarle directamente al cliente por WhatsApp transmitiendo esta solución. No menciones que eres una IA ni que hablaste con un administrador, responde como parte del equipo.`;

  const contenidoInstruccion = typeof entradaAdmin.partesGemini === 'string'
    ? `Redacta la respuesta para el cliente siguiendo esta instrucción del administrador: ${entradaAdmin.partesGemini}`
    : [
        { text: 'Escucha o analiza la instrucción del administrador y redacta la respuesta profesional para el cliente:' },
        ...entradaAdmin.partesGemini.filter(p => p.inlineData)
      ];

  const respuestaParaCliente = await generarRespuestaConMemoria(promptRedaccion, historial, contenidoInstruccion, false);

  // 1. Enviar al cliente y reactivar su bot
  await enviarMensajeWhatsApp(phoneId, focus.clienteTelefono, respuestaParaCliente);
  await guardarMensaje(clienteRef, 'model', respuestaParaCliente);
  await clienteRef.update({ botPausado: false });

  // 2. Cerrar el asunto en cola_admin y liberar el Modo Enfoque
  if (focus.colaId) {
    await db.collection('cola_admin').doc(focus.colaId).update({
      estado: 'resuelta',
      instruccionAdmin: entradaAdmin.textoHistorial,
      respuestaEnviada: respuestaParaCliente,
      resuelta_en: admin.firestore.FieldValue.serverTimestamp()
    });
  }
  await db.collection('negocios').doc(phoneId).update({ adminFocus: null });

  // 3. Revisar si quedaron más asuntos pendientes en la cola
  const colaSnap = await db.collection('cola_admin').where('estado', '==', 'pendiente').get();
  const restantes = colaSnap.docs.filter(d => d.data().phoneId === phoneId).length;

  const avisoRestantes = restantes > 0
    ? `\n\n🔔 Tienes *${restantes}* asunto(s) pendiente(s) en tu bandeja.`
    : '\n\n✅ *Bandeja al día.* No tienes más asuntos pendientes.';

  const botones = restantes > 0
    ? [{ id: 'cat_cola', title: `🔔 Ver Pendientes (${restantes})` }, { id: 'nav_home', title: '🏠 Menú Principal' }]
    : [{ id: 'nav_home', title: '🏠 Menú Principal' }];

  await enviarBotonesWhatsApp(
    phoneId,
    configNegocio.adminPhone,
    `✅ *Enviado a ${focus.titulo}:*\n"${respuestaParaCliente}"${avisoRestantes}`,
    botones
  );
}

// =========================================================
// ESCALACIÓN HACIA LA COLA DEL ADMINISTRADOR
// =========================================================
async function ejecutarEscalacion(phoneId, configNegocio, clienteRef, numeroCliente, nombreCliente, ultimoMensaje, resumen, mensajePrevio = '') {
  const mensajeParaCliente = mensajePrevio || 'Dame un momento, estoy consultando esto con el equipo para darte una respuesta exacta. Enseguida te confirmo.';
  await clienteRef.update({ botPausado: true });
  await guardarMensaje(clienteRef, 'model', mensajeParaCliente);
  await enviarMensajeWhatsApp(phoneId, numeroCliente, mensajeParaCliente);

  const detalleAdmin = `🚨 *Intervención requerida*\n\n` +
    `👤 *Cliente:* ${nombreCliente} (${numeroCliente})\n` +
    `💬 *Dijo:* "${ultimoMensaje}"\n` +
    `📋 *Contexto:* ${resumen}\n\n` +
    `_Abre tu Bandeja de Pendientes (escribe *menu*) y toca "Atender ahora" para responderle en Modo Enfoque._`;

  await notificarOEncolarAdmin(
    db, admin, phoneId, configNegocio, 'escalacion',
    nombreCliente,
    detalleAdmin,
    numeroCliente,
    enviarMensajeWhatsApp
  );
}

// --- PARSEO Y GUARDADO ESTRUCTURADO ---

function parsearRespuestaIA(textoCrudo) {
  try {
    const limpio = String(textoCrudo || '')
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const obj = JSON.parse(limpio);

    const respuestaLimpia = String(obj.respuesta || '')
      .replace(/\[ABRIR_PORTAL\]/g, '')
      .replace(/\[ESCALAR\]/g, '')
      .replace(/\[LEAD:\{[\s\S]*?\}\]/g, '')
      .trim();

    return {
      respuesta: respuestaLimpia,
      datosNuevos: obj.datosNuevos || {},
      accion: obj.accion || 'NINGUNA',
      resumenEscalar: obj.resumenEscalar || ''
    };
  } catch (err) {
    console.warn('Fallback: Gemini no devolvió JSON válido:', err.message);
    return {
      respuesta: String(textoCrudo || '')
        .replace(/\[ABRIR_PORTAL\]/g, '')
        .replace(/\[ESCALAR\]/g, '')
        .replace(/\[LEAD:\{[\s\S]*?\}\]/g, '')
        .trim(),
      datosNuevos: {},
      accion: 'NINGUNA',
      resumenEscalar: ''
    };
  }
}

async function guardarDatosLead(clienteRef, datosNuevos) {
  const camposPrimarios = ['nombreContacto', 'negocio', 'giro', 'ciudad', 'correo', 'direccion', 'contactoPrevio'];
  const leadUpdate = {};
  const primariosUpdate = {};
  let hayDatos = false;

  for (const [clave, valor] of Object.entries(datosNuevos)) {
    if (valor !== null && valor !== undefined && valor !== '') {
      leadUpdate[clave] = valor;
      if (camposPrimarios.includes(clave)) {
        primariosUpdate[clave] = valor;
      }
      hayDatos = true;
    }
  }

  if (!hayDatos) return;

  const payload = {
    esLead: true,
    lead_actualizado: admin.firestore.FieldValue.serverTimestamp(),
    lead: leadUpdate
  };

  if (Object.keys(primariosUpdate).length > 0) {
    payload.datosPrimarios = primariosUpdate;
  }

  await clienteRef.set(payload, { merge: true });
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

async function generarRespuestaConMemoria(systemPrompt, historial, contenidoUsuario, usarJson = false) {
  const modelosUnicos = [...new Set(MODELOS_RESPALDO)];

  for (const nombreModelo of modelosUnicos) {
    try {
      const configModelo = {
        model: nombreModelo,
        systemInstruction: systemPrompt
      };

      if (usarJson) {
        configModelo.generationConfig = {
          responseMimeType: 'application/json'
        };
      }

      const model = genAI.getGenerativeModel(configModelo);
      const chat = model.startChat({ history: historial });
      const result = await chat.sendMessage(contenidoUsuario);
      const texto = result.response.text();
      if (texto) return texto;
    } catch (err) {
      console.warn(`Fallo con ${nombreModelo} (${err.status || err.message}). Probando respaldo...`);
    }
  }

  return usarJson
    ? JSON.stringify({ respuesta: 'Hola, en este momento tengo mucha demanda en el sistema. ¿Podrías repetirme tu mensaje en un par de minutos?', datosNuevos: {}, accion: 'NINGUNA', resumenEscalar: '' })
    : 'Hola, en este momento tengo mucha demanda en el sistema. ¿Podrías repetirme tu mensaje en un par de minutos?';
}
