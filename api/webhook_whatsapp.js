import { GoogleGenerativeAI } from '@google/generative-ai';

// Inicializar Gemini
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Lista de modelos en orden de prioridad (si uno falla por 503/429, pasa al siguiente)
const MODELOS_RESPALDO = [
  process.env.GEMINI_MODEL || 'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-2.0-flash',
  'gemini-pro-latest'
];

export default async function handler(req, res) {
  // 1. VALIDACIÓN DEL WEBHOOK (GET)
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const verify_token = process.env.WEBHOOK_VERIFY_TOKEN;

    if (mode === 'subscribe' && token === verify_token) {
      return res.status(200).send(challenge);
    }
    return res.status(403).json({ error: 'Token incorrecto' });
  }

  // 2. RECEPCIÓN Y PROCESAMIENTO DE MENSAJES (POST)
  if (req.method === 'POST') {
    try {
      const body = req.body;

      if (body.object === 'whatsapp_business_account') {
        const entry = body.entry?.[0];
        const changes = entry?.changes?.[0];
        const value = changes?.value;
        const messages = value?.messages;

        // Procesar solo si es un mensaje entrante de texto
        if (messages && messages[0] && messages[0].type === 'text') {
          const numeroRemitente = normalizarNumero(messages[0].from);
          const textoRecibido = messages[0].text.body;

          console.log(`Recibido de ${numeroRemitente}: ${textoRecibido}`);

          // A. Generar respuesta con Gemini (con respaldo automático)
          const respuestaIA = await generarRespuestaConRespaldo(textoRecibido);
          console.log(`Respuesta de IA: ${respuestaIA}`);

          // B. Enviar la respuesta por WhatsApp
          await enviarMensajeWhatsApp(numeroRemitente, respuestaIA);
        }
      }

      // Siempre devolver 200 OK rápido para que Meta no reintente en bucle
      return res.status(200).send('EVENT_RECEIVED');

    } catch (error) {
      console.error('Error crítico procesando el webhook:', error);
      // Devolver 200 evita que Meta reenvíe el mismo webhook repetidamente
      return res.status(200).send('EVENT_RECEIVED');
    }
  }

  return res.status(405).json({ error: 'Método no permitido' });
}

// --- GENERACIÓN CON FALLBACK AUTOMÁTICO ---
async function generarRespuestaConRespaldo(textoUsuario) {
  const prompt = `Un usuario de WhatsApp dice: "${textoUsuario}". Responde de manera breve, amigable y natural, ideal para un chat de celular.`;

  // Eliminar duplicados por si GEMINI_MODEL coincide con uno de la lista
  const modelosUnicos = [...new Set(MODELOS_RESPALDO)];

  for (const nombreModelo of modelosUnicos) {
    try {
      const model = genAI.getGenerativeModel({ model: nombreModelo });
      const result = await model.generateContent(prompt);
      const texto = result.response.text();

      if (texto) {
        console.log(`Respondido exitosamente con: ${nombreModelo}`);
        return texto;
      }
    } catch (err) {
      console.warn(`Fallo con ${nombreModelo} (${err.status || err.message}). Probando siguiente modelo...`);
    }
  }

  // Contingencia si todos los modelos de Google están caídos al mismo tiempo
  return 'Hola, en este momento tengo mucha demanda en el sistema. ¿Podrías repetirme tu mensaje en un par de minutos?';
}

// --- NORMALIZACIÓN DE NÚMEROS DE MÉXICO ---
function normalizarNumero(numero) {
  // Convierte 521XXXXXXXXXX (13 dígitos) a 52XXXXXXXXXX (12 dígitos)
  if (numero.startsWith('521') && numero.length === 13) {
    return '52' + numero.slice(3);
  }
  return numero;
}

// --- ENVÍO DE MENSAJE A META CLOUD API ---
async function enviarMensajeWhatsApp(numeroDestino, texto) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_ID;
  const url = `https://graph.facebook.com/v21.0/${phoneId}/messages`;

  const payload = {
    messaging_product: 'whatsapp',
    to: numeroDestino,
    type: 'text',
    text: { body: texto }
  };

  const respuesta = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!respuesta.ok) {
    const errorData = await respuesta.json();
    console.error('Error enviando mensaje a Meta:', errorData);
  } else {
    console.log(`Mensaje entregado con éxito a ${numeroDestino}.`);
  }
}
