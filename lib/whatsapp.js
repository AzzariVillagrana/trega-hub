export function normalizarNumero(numero) {
  if (numero.startsWith('521') && numero.length === 13) {
    return '52' + numero.slice(3);
  }
  return numero;
}

export function limpiarTel(raw) {
  const digitos = String(raw || '').replace(/\D/g, '');
  if (digitos.length === 10) return '52' + digitos;
  if (digitos.startsWith('521') && digitos.length === 13) return '52' + digitos.slice(3);
  return digitos;
}

function limpiarParametroPlantilla(texto) {
  return String(texto || '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 900);
}

export async function descargarMediaWhatsApp(mediaId) {
  const token = process.env.WHATSAPP_TOKEN;

  const metaRes = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!metaRes.ok) {
    console.error('Error obteniendo URL de media:', await metaRes.text());
    return null;
  }
  const metaData = await metaRes.json();

  const fileRes = await fetch(metaData.url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!fileRes.ok) {
    console.error('Error descargando archivo de media:', fileRes.status);
    return null;
  }

  const arrayBuffer = await fileRes.arrayBuffer();
  const base64 = Buffer.from(arrayBuffer).toString('base64');
  const mimeType = (metaData.mime_type || 'audio/ogg').split(';')[0].trim();

  return { base64, mimeType };
}

export async function enviarMensajeWhatsApp(phoneId, numeroDestino, texto) {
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
  return data.messages?.[0]?.id || null;
}

export async function enviarImagenWhatsApp(phoneId, numeroDestino, imageUrl, caption = '') {
  const token = process.env.WHATSAPP_TOKEN;
  const url = `https://graph.facebook.com/v21.0/${phoneId}/messages`;

  const imagePayload = { link: imageUrl };
  if (caption) imagePayload.caption = caption;

  const respuesta = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: numeroDestino,
      type: 'image',
      image: imagePayload
    })
  });

  const data = await respuesta.json();
  if (!respuesta.ok) {
    console.error('Error enviando imagen a Meta:', data);
    return null;
  }
  return data.messages?.[0]?.id || null;
}

export async function enviarPlantillaEscalacion(phoneId, numeroDestino, cliente, mensaje, contexto) {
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
  return data.messages?.[0]?.id || null;
}

export async function enviarListaWhatsApp(phoneId, numeroDestino, tituloHeader, cuerpo, pie, textoBoton, secciones) {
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
      type: 'interactive',
      interactive: {
        type: 'list',
        header: { type: 'text', text: tituloHeader },
        body: { text: cuerpo },
        footer: { text: pie },
        action: {
          button: textoBoton,
          sections: secciones
        }
      }
    })
  });

  const data = await respuesta.json();
  if (!respuesta.ok) {
    console.error('Error enviando lista interactiva:', data);
    return null;
  }
  return data.messages?.[0]?.id || null;
}

export async function enviarBotonesWhatsApp(phoneId, numeroDestino, cuerpo, botones) {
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
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: cuerpo },
        action: {
          buttons: botones.map(b => ({
            type: 'reply',
            reply: { id: b.id, title: b.title }
          }))
        }
      }
    })
  });

  const data = await respuesta.json();
  if (!respuesta.ok) {
    console.error('Error enviando botones interactivos:', data);
    return null;
  }
  return data.messages?.[0]?.id || null;
}
