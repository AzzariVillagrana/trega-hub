import { GoogleGenerativeAI } from '@google/generative-ai';
import admin from 'firebase-admin';

// 1. INICIALIZAR FIREBASE ADMIN (Seguro para entorno Serverless de Vercel)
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
  process.env.GEMINI_MODEL || 'gemini-flash-latest',
  'gemini-flash-lite-latest',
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
          const numeroRemitente = normalizarNumero(messages[0].from);
          const nombrePerfil = value?.contacts?.[0]?.profile?.name || 'Cliente WhatsApp';
          const textoRecibido = messages[0].text.body;

          console.log(`Recibido de ${numeroRemitente} (${nombrePerfil}): ${textoRecibido}`);

          // A. Leer configuración del negocio desde Firestore
          const configNegocio = await obtenerConfigNegocio(phoneId);
          if (!configNegocio.botActivo) {
            console.log(`Bot pausado para el negocio ${phoneId}. No se responde.`);
            return res.status(200).send('EVENT_RECEIVED');
          }

          // B. Registrar/actualizar cliente y obtener historial reciente
          const clienteRef = db.collection('clientes').doc(numeroRemitente);
          await registrarOActualizarCliente(clienteRef, nombrePerfil);
          const historial = await obtenerHistorial(clienteRef, 8);

          // C. Guardar el mensaje del usuario en Firestore
          await guardarMensaje(clienteRef, 'user', textoRecibido);

          // D. Generar respuesta con Gemini usando el prompt del negocio + historial
          const respuestaIA = await generarRespuestaConMemoria(
            configNegocio.systemPrompt,
            historial,
            textoRecibido
          );
          console.log(`Respuesta de IA: ${respuestaIA}`);

          // E. Guardar respuesta de la IA en Firestore y enviar por WhatsApp
          await guardarMensaje(clienteRef, 'model', respuestaIA);
          await enviarMensajeWhatsApp(phoneId, numeroRemitente, respuestaIA);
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

// --- FUNCIONES DE FIRESTORE ---

async function obtenerConfigNegocio(phoneId) {
  const doc = await db.collection('negocios').doc(phoneId).get();
  if (doc.exists) {
    return doc.data();
  }
  // Configuración por defecto si aún no se crea el documento
  return {
    botActivo: true,
    systemPrompt: 'Eres un asistente virtual amigable y breve para WhatsApp.'
  };
}

async function registrarOActualizarCliente(clienteRef, nombrePerfil) {
  const doc = await clienteRef.get();
  if (!doc.exists) {
    await clienteRef.set({
      nombre: nombrePerfil,
      estado: 'activo',
      fecha_registro: admin.firestore.FieldValue.serverTimestamp(),
      ultimo_contacto: admin.firestore.FieldValue.serverTimestamp()
    });
  } else {
    await clienteRef.update({
      ultimo_contacto: admin.firestore.FieldValue.serverTimestamp()
    });
  }
}

async function obtenerHistorial(clienteRef, limite = 8) {
  const snapshot = await clienteRef
    .collection('mensajes')
    .orderBy('timestamp', 'desc')
    .limit(limite)
    .get();

  // Invertimos para orden cronológico y damos el formato que exige Gemini
  const historial = snapshot.docs.reverse().map(doc => {
    const data = doc.data();
    return {
      role: data.role, // 'user' o 'model'
      parts: [{ text: data.text }]
    };
  });

  // Gemini exige que el historial comience siempre con un mensaje de 'user'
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

  if (!respuesta.ok) {
    const errorData = await respuesta.json();
    console.error('Error enviando mensaje a Meta:', errorData);
  } else {
    console.log(`Mensaje entregado con éxito a ${numeroDestino}.`);
  }
}
