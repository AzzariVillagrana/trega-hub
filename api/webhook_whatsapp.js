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
            // A1. Comandos de control (/estado, /pausar, /activar, /pendientes, /leads, /prompt, /catalogo, /reactivar, /escribir, /ayuda)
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

          const bloqueConocimiento = configNegocio.baseConocimiento
            ? `\n\nINFORMACIÓN OFICIAL DEL NEGOCIO (CATÁLOGO, PRECIOS Y FAQS):\n${configNegocio.baseConocimiento}`
            : '';

          const promptConReglas = `${configNegocio.systemPrompt}${bloqueConocimiento}

REGLAS DE RESPUESTA PARA WHATSAPP:
- Responde usando únicamente la información oficial del negocio.
- Sé breve, claro y usa formato limpio de WhatsApp (*negritas* y listas cortas).
- Cierra siempre con una pregunta corta que avance la venta o resuelva el siguiente paso.

EXTRACCIÓN AUTOMÁTICA DE DATOS (OCULTO PARA EL CLIENTE):
Si en este mensaje el cliente menciona alguno de estos datos: nombre de su negocio/restaurante, cantidad de mesas, ciudad o paquete de interés, agrega EXACTAMENTE al final de tu respuesta una etiqueta JSON con SOLO los campos nuevos que detectaste:
[LEAD:{"negocio":"Nombre","mesas":15,"ciudad":"Tepic","interes":"Paquete Restaurante"}]
(No inventes campos que el cliente no haya dicho. Si no dio datos nuevos, no agregues la etiqueta).

REGLA ESTRICTA DE ESCALACIÓN:
Si el cliente pide algo que NO está en la información oficial, solicita descuentos especiales, requiere aprobación, soporte técnico específico o pide hablar con un humano, NO inventes la respuesta.
Responde iniciando con la etiqueta [ESCALAR] seguida de un resumen breve para el administrador (puedes incluir la etiqueta [LEAD:{...}] al final si también dio datos).
Ejemplo: [ESCALAR] El cliente pregunta si podemos hacerle un 15% de descuento por pago anual.`;

          const respuestaCruda = await generarRespuestaConMemoria(
            promptConReglas,
            historial,
            entrada.partesGemini
          );

          // Extraer y guardar datos de lead si Gemini los detectó, y limpiar el texto para WhatsApp
          const respuestaIA = await extraerYGuardarLead(clienteRef, respuestaCruda);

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
  const partes = texto.trim().split(/\s+/);
  const comando = partes[0].toLowerCase();
  const restoTexto = texto.trim().slice(comando.length).trim();
  const negocioRef = db.collection('negocios').doc(phoneId);

  // Normaliza teléfonos escritos por el admin (acepta 10 dígitos, 52... o 521...)
  const limpiarTel = (raw) => {
    const digitos = String(raw || '').replace(/\D/g, '');
    if (digitos.length === 10) return '52' + digitos;
    if (digitos.startsWith('521') && digitos.length === 13) return '52' + digitos.slice(3);
    return digitos;
  };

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

  if (comando === '/leads') {
    const snapshot = await db.collection('clientes')
      .where('esLead', '==', true)
      .get();

    if (snapshot.empty) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '📭 Aún no hay leads calificados registrados.');
      return;
    }

    const leads = snapshot.docs
      .map(doc => ({ tel: doc.id, ...doc.data() }))
      .sort((a, b) => (b.ultimo_contacto?.toMillis() || 0) - (a.ultimo_contacto?.toMillis() || 0))
      .slice(0, 10);

    const lista = leads.map((c, i) => {
      const l = c.lead || {};
      const detalles = [
        l.negocio ? `🏪 ${l.negocio}` : null,
        l.mesas ? `🪑 ${l.mesas} mesas` : null,
        l.ciudad ? `📍 ${l.ciudad}` : null,
        l.interes ? `📦 ${l.interes}` : null
      ].filter(Boolean).join(' | ');

      return `${i + 1}. *${c.nombre}* (${c.tel})\n   ${detalles || '_Sin detalles_'}`;
    }).join('\n\n');

    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `🎯 *Últimos Leads Calificados (${leads.length}):*\n\n${lista}`
    );
    return;
  }

  if (comando === '/prompt') {
    if (!restoTexto) {
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `📝 *Prompt actual:*\n\n${configNegocio.systemPrompt || '(Sin configurar)'}\n\n_Para cambiarlo, envía: /prompt [nuevas instrucciones]_`
      );
      return;
    }

    await negocioRef.update({ systemPrompt: restoTexto });
    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `✅ *Prompt actualizado en Firestore.*\n\nNuevo prompt:\n"${restoTexto}"`
    );
    return;
  }

  if (comando === '/catalogo') {
    if (!restoTexto) {
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `📦 *Catálogo / Base de conocimiento actual:*\n\n${configNegocio.baseConocimiento || '(Vacío)'}\n\n_Para actualizarlo, envía: /catalogo [toda la info de servicios y precios]_`
      );
      return;
    }

    await negocioRef.update({ baseConocimiento: restoTexto });
    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `✅ *Catálogo actualizado en Firestore.* El bot ya está respondiendo con esta información.`
    );
    return;
  }

  if (comando === '/reactivar') {
    const tel = limpiarTel(partes[1]);
    if (!tel || tel.length < 10) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '⚠️ Uso correcto: */reactivar 3111540538*');
      return;
    }

    const clienteRef = db.collection('clientes').doc(tel);
    const clienteDoc = await clienteRef.get();

    if (!clienteDoc.exists) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `⚠️ No encontré ningún cliente registrado con el número *${tel}*.`);
      return;
    }

    await clienteRef.update({ botPausado: false });

    // Cerrar escalaciones pendientes de ese cliente para mantener limpia la lista
    const escSnap = await db.collection('escalaciones')
      .where('estado', '==', 'pendiente')
      .get();

    const cierres = escSnap.docs
      .filter(d => d.data().phoneId === phoneId && d.data().clienteTelefono === tel)
      .map(d => d.ref.update({
        estado: 'resuelta',
        instruccionAdmin: 'Reactivado manualmente con /reactivar',
        fecha_resolucion: admin.firestore.FieldValue.serverTimestamp()
      }));
    await Promise.all(cierres);

    await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `✅ Bot reactivado para *${tel}* (${cierres.length} escalaciones cerradas).`);
    return;
  }

  if (comando === '/escribir') {
    const tel = limpiarTel(partes[1]);
    const mensajeTexto = partes.slice(2).join(' ').trim();

    if (!tel || tel.length < 10 || !mensajeTexto) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '⚠️ Uso correcto: */escribir 3111540538 Hola, te confirmo tu cita*');
      return;
    }

    const enviadoId = await enviarMensajeWhatsApp(phoneId, tel, mensajeTexto);
    if (!enviadoId) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `❌ No se pudo enviar el mensaje a *${tel}* (revisa los logs de Vercel; recuerda que si pasaron más de 24h desde su último mensaje, Meta bloquea texto libre).`);
      return;
    }

    // Guardar en Firestore para que la IA tenga contexto si el cliente responde
    const clienteRef = db.collection('clientes').doc(tel);
    await registrarOActualizarCliente(clienteRef, 'Cliente WhatsApp');
    await guardarMensaje(clienteRef, 'model', mensajeTexto);

    await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `📤 *Mensaje enviado a ${tel}:*\n"${mensajeTexto}"`);
    return;
  }

  // --- CONTROLADOR DE HARDWARE NFC ---

  if (comando === '/nfc_crear') {
    const cantidad = Math.min(Math.max(parseInt(partes[1], 10) || 5, 1), 50);
    const snap = await db.collection('inventario_nfc').get();

    // Calcular el siguiente número secuencial (0001, 0002...)
    let maxNum = 0;
    snap.docs.forEach(d => {
      const n = parseInt(d.id, 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    });

    const batch = db.batch();
    const creados = [];

    for (let i = 1; i <= cantidad; i++) {
      const tagId = String(maxNum + i).padStart(4, '0');
      const ref = db.collection('inventario_nfc').doc(tagId);
      batch.set(ref, {
        estado: 'disponible',
        clienteTelefono: null,
        negocioNombre: null,
        urlDestino: null,
        escaneos: 0,
        creado_en: admin.firestore.FieldValue.serverTimestamp()
      });
      creados.push(tagId);
    }

    await batch.commit();
    const primero = creados[0];
    const ultimo = creados[creados.length - 1];

    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `🏷️ *${cantidad} tags NFC creados en inventario*\n\n• Rango: *#${primero}* al *#${ultimo}*\n• Enlace ejemplo: https://trega.app/t/${primero}\n\n_Usa /nfc_asignar [tel] [cantidad] [url] para vincularlos a un cliente._`
    );
    return;
  }

  if (comando === '/nfc_estado') {
    const snap = await db.collection('inventario_nfc').get();
    let disponibles = 0, asignados = 0, suspendidos = 0, escaneos = 0;

    snap.docs.forEach(d => {
      const data = d.data();
      if (data.estado === 'disponible') disponibles++;
      else if (data.estado === 'asignado') asignados++;
      else if (data.estado === 'suspendido') suspendidos++;
      escaneos += (data.escaneos || 0);
    });

    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `📦 *Inventario NFC Trega*\n\n• Total registrados: *${snap.size}*\n• 🟢 Disponibles: *${disponibles}*\n• 🔵 Asignados: *${asignados}*\n• 🔴 Suspendidos: *${suspendidos}*\n• 📱 Escaneos totales: *${escaneos}*`
    );
    return;
  }

  if (comando === '/nfc_asignar') {
    const tel = limpiarTel(partes[1]);
    const cantidad = parseInt(partes[2], 10);
    let urlDestino = partes[3];

    if (!tel || tel.length < 10 || !cantidad || cantidad < 1 || !urlDestino) {
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        '⚠️ Uso correcto:\n*/nfc_asignar 3111540538 3 https://ejemplo.com/menu*'
      );
      return;
    }

    if (!urlDestino.startsWith('http://') && !urlDestino.startsWith('https://')) {
      urlDestino = 'https://' + urlDestino;
    }

    // Buscar tags disponibles
    const dispSnap = await db.collection('inventario_nfc')
      .where('estado', '==', 'disponible')
      .get();

    const disponibles = dispSnap.docs.sort((a, b) => a.id.localeCompare(b.id));

    if (disponibles.length < cantidad) {
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `⚠️ Solo hay *${disponibles.length}* tags disponibles y pediste *${cantidad}*. Crea más con */nfc_crear ${cantidad - disponibles.length}*.`
      );
      return;
    }

    // Obtener nombre del negocio si existe en clientes
    const clienteDoc = await db.collection('clientes').doc(tel).get();
    const clienteData = clienteDoc.exists ? clienteDoc.data() : {};
    const negocioNombre = clienteData.lead?.negocio || clienteData.nombre || tel;

    const seleccionados = disponibles.slice(0, cantidad);
    const batch = db.batch();
    const listaLinks = [];

    seleccionados.forEach(doc => {
      batch.update(doc.ref, {
        estado: 'asignado',
        clienteTelefono: tel,
        negocioNombre,
        urlDestino,
        asignado_en: admin.firestore.FieldValue.serverTimestamp()
      });
      listaLinks.push(`• *#${doc.id}* → https://trega.app/t/${doc.id}`);
    });

    await batch.commit();

    const primerId = seleccionados[0].id;
    const qrEjemplo = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(`https://trega.app/t/${primerId}`)}`;

    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `✅ *${cantidad} tags NFC asignados a ${negocioNombre}* (${tel})\n\n` +
      `🔗 *Destino:* ${urlDestino}\n\n` +
      `*Enlaces permanentes (para grabar en chips/QR):*\n${listaLinks.slice(0, 10).join('\n')}` +
      (listaLinks.length > 10 ? `\n_...y ${listaLinks.length - 10} más._` : '') +
      `\n\n🖼️ *QR del #${primerId} (listo para escanear/imprimir):*\n${qrEjemplo}\n\n_Usa /nfc_qr [id] para obtener el QR de cualquier otro tag._`
    );
    return;
  }

  if (comando === '/nfc_qr') {
    const tagId = String(partes[1] || '').replace(/\D/g, '').padStart(4, '0');
    if (!partes[1]) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, '⚠️ Uso correcto: */nfc_qr 0001*');
      return;
    }

    const doc = await db.collection('inventario_nfc').doc(tagId).get();
    if (!doc.exists) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `⚠️ El tag *#${tagId}* no existe.`);
      return;
    }

    const d = doc.data();
    const urlPermanente = `https://trega.app/t/${tagId}`;
    const urlQR = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(urlPermanente)}`;

    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `🏷️ *Tag NFC #${tagId}*\n• Estado: *${d.estado}*\n• Negocio: ${d.negocioNombre || 'Sin asignar'}\n• Escaneos: ${d.escaneos || 0}\n• Link: ${urlPermanente}\n\n🖼️ *Código QR:*\n${urlQR}`
    );
    return;
  }

  if (comando === '/nfc_pausar' || comando === '/nfc_activar') {
    const tel = limpiarTel(partes[1]);
    if (!tel || tel.length < 10) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `⚠️ Uso correcto: *${comando} 3111540538*`);
      return;
    }

    const nuevoEstado = comando === '/nfc_pausar' ? 'suspendido' : 'asignado';
    const snap = await db.collection('inventario_nfc')
      .where('clienteTelefono', '==', tel)
      .get();

    if (snap.empty) {
      await enviarMensajeWhatsApp(phoneId, configNegocio.adminPhone, `⚠️ No hay tags NFC vinculados al número *${tel}*.`);
      return;
    }

    const batch = db.batch();
    snap.docs.forEach(doc => batch.update(doc.ref, { estado: nuevoEstado }));
    await batch.commit();

    const icono = nuevoEstado === 'suspendido' ? '🔴 Suspendidos' : '🟢 Reactivados';
    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `${icono} *${snap.size} tags NFC* del cliente *${tel}*.`
    );
    return;
  }

  // /ayuda o comando desconocido
  await enviarMensajeWhatsApp(
    phoneId,
    configNegocio.adminPhone,
    `🛠️ *Comandos de Administrador*\n\n` +
    `• */estado* — Ver estado del bot y pendientes\n` +
    `• */pendientes* — Listar clientes esperando respuesta\n` +
    `• */leads* — Ver últimos prospectos calificados\n` +
    `• */pausar* — Apagar el bot globalmente\n` +
    `• */activar* — Encender el bot globalmente\n` +
    `• */prompt* — Ver o actualizar instrucciones del bot\n` +
    `• */catalogo* — Ver o actualizar planes, precios y FAQs\n` +
    `• */reactivar [tel]* — Reactivar bot para un cliente\n` +
    `• */escribir [tel] [msg]* — Enviar mensaje a un cliente`
  );
}

// --- LÓGICA DE ESCALACIÓN Y ADMIN ---

async function ejecutarEscalacion(phoneId, configNegocio, clienteRef, numeroCliente, nombreCliente, ultimoMensaje, resumen, mensajePrevio = '') {
  const mensajeParaCliente = mensajePrevio || 'Dame un momento, estoy consultando esto con el equipo para darte una respuesta exacta. Enseguida te confirmo.';
  await clienteRef.update({ botPausado: true });
  await guardarMensaje(clienteRef, 'model', mensajeParaCliente);
  await enviarMensajeWhatsApp(phoneId, numeroCliente, mensajeParaCliente);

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

    for (const [clave, valor] of Object.entries(datosNuevos)) {
      if (valor !== null && valor !== undefined && valor !== '') {
        actualizacion[`lead.${clave}`] = valor;
      }
    }

    await clienteRef.update(actualizacion);
    console.log('Lead guardado/actualizado en Firestore:', datosNuevos);
  } catch (err) {
    console.warn('No se pudo parsear el JSON de [LEAD]:', err.message);
  }

  // Devolver el texto completamente limpio sin la etiqueta oculta
  return textoRespuesta.replace(/\[LEAD:\{[\s\S]*?\}\]/g, '').trim();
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
