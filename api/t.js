import admin from 'firebase-admin';

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}
const db = admin.firestore();

export default async function handler(req, res) {
  const rawId = String(req.query.id || '').trim();
  const tagId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');

  if (!tagId) {
    return res.status(400).send(renderPantalla('Tag inválido', 'El enlace escaneado no tiene un identificador válido.', '#6b7280'));
  }

  try {
    const tagRef = db.collection('inventario_nfc').doc(tagId);
    const doc = await tagRef.get();

    if (!doc.exists) {
      return res.status(404).send(renderPantalla('Tag no registrado', `El identificador #${tagId} aún no existe en el inventario de Trega.`, '#6b7280'));
    }

    const data = doc.data();

    // 1. Tag activo y asignado -> contar escaneo y redirigir al menú
    if (data.estado === 'asignado' && data.urlDestino) {
      await tagRef.update({
        escaneos: admin.firestore.FieldValue.increment(1),
        ultimo_escaneo: admin.firestore.FieldValue.serverTimestamp()
      });
      return res.redirect(302, data.urlDestino);
    }

    // 2. Tag suspendido (corte por falta de pago o pausa manual)
    if (data.estado === 'suspendido') {
      return res.status(200).send(
        renderPantalla(
          'Menú temporalmente no disponible',
          `El servicio de menú digital para ${data.negocioNombre || 'este establecimiento'} se encuentra pausado.`,
          '#dc2626'
        )
      );
    }

    // 3. Tag en inventario pero aún sin cliente
    return res.status(200).send(
      renderPantalla(
        `Trega NFC #${tagId}`,
        'Este dispositivo está listo en inventario y pendiente de vinculación a un negocio.',
        '#7c3aed'
      )
    );

  } catch (error) {
    console.error('Error en redireccionador NFC:', error);
    return res.status(500).send(renderPantalla('Error temporal', 'Intenta escanear nuevamente en unos segundos.', '#dc2626'));
  }
}

function renderPantalla(titulo, mensaje, colorAcento) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${titulo} | Trega</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }
    .card { background: #1e293b; border-top: 4px solid ${colorAcento}; border-radius: 16px; padding: 32px 24px; max-width: 380px; width: 100%; text-align: center; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.4); }
    h1 { font-size: 20px; margin: 0 0 12px; }
    p { font-size: 15px; color: #cbd5e1; line-height: 1.5; margin: 0 0 24px; }
    .brand { font-size: 12px; letter-spacing: 1px; text-transform: uppercase; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${titulo}</h1>
    <p>${mensaje}</p>
    <div class="brand">Powered by Trega</div>
  </div>
</body>
</html>`;
}
