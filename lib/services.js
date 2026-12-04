// =========================================================
// GESTOR CENTRAL DE SERVICIOS Y TARIFAS (FUENTE ÚNICA)
// =========================================================

export const SERVICIO_DEFAULT_NFC = {
  nombre: 'Menú Digital NFC',
  activo: true,
  tipoTarifa: 'ambos', // 'inicial' | 'mensual' | 'ambos'
  costoMensual: 299,
  descuentoMaxRetencion: 20, // % máximo que la IA/portal puede ofrecer para retener
  tiemposEntrega: 'Menú digital listo en 24 a 48 horas | Acrílicos físicos entregados en 5 a 7 días hábiles.',
  condiciones: 'Incluye diseño inicial, hospedaje web, actualizaciones de precios/platillos y soporte por WhatsApp. Sin plazos forzosos.',
  paquetes: {
    demo: { nombre: 'Prueba (3 mesas)', mesas: 3, precioInicial: 990 },
    inicial: { nombre: 'Inicial (10 mesas)', mesas: 10, precioInicial: 2490 },
    restaurante: { nombre: 'Restaurante (20 mesas)', mesas: 20, precioInicial: 3990 }
  }
};

/**
 * Obtiene todos los servicios activos de Firestore.
 * Si la colección está vacía, siembra automáticamente el servicio base menu_nfc.
 */
export async function obtenerServicios(db, soloActivos = true) {
  const snap = await db.collection('servicios_catalogo').get();

  if (snap.empty) {
    await db.collection('servicios_catalogo').doc('menu_nfc').set(SERVICIO_DEFAULT_NFC);
    return [{ id: 'menu_nfc', ...SERVICIO_DEFAULT_NFC }];
  }

  const lista = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return soloActivos ? lista.filter(s => s.activo !== false) : lista;
}

/**
 * Obtiene un servicio específico por ID (ej. 'menu_nfc').
 */
export async function obtenerServicioPorId(db, servicioId = 'menu_nfc') {
  const doc = await db.collection('servicios_catalogo').doc(servicioId).get();
  if (doc.exists) return { id: doc.id, ...doc.data() };

  // Si no existe, crear el default
  await db.collection('servicios_catalogo').doc('menu_nfc').set(SERVICIO_DEFAULT_NFC);
  return { id: 'menu_nfc', ...SERVICIO_DEFAULT_NFC };
}

/**
 * Genera el bloque de texto oficial que se inyecta a Gemini.
 * Garantiza transparencia total y evita que la IA invente precios o pruebas gratis.
 */
export function formatearCatalogoParaIA(servicios) {
  if (!servicios || servicios.length === 0) {
    return 'No hay servicios activos configurados actualmente.';
  }

  return servicios.map(s => {
    let textoTarifa = '';
    if (s.tipoTarifa === 'inicial') textoTarifa = 'Solo pago inicial (sin mensualidad)';
    else if (s.tipoTarifa === 'mensual') textoTarifa = `Solo suscripción mensual ($${s.costoMensual} MXN/mes)`;
    else textoTarifa = `Pago inicial + Mantenimiento mensual ($${s.costoMensual} MXN/mes)`;

    const listaPaquetes = Object.entries(s.paquetes || {})
      .map(([, p]) => `  - ${p.nombre}: $${p.precioInicial} MXN inicial (${p.mesas} unidades)`)
      .join('\n');

    return `SERVICIO: ${s.nombre} (ID: ${s.id})
- Esquema de cobro: ${textoTarifa}
- Paquetes disponibles:
${listaPaquetes}
- Tiempos de entrega: ${s.tiemposEntrega}
- Condiciones: ${s.condiciones}
- Política de descuentos: NO ofrezcas descuentos ni pruebas gratis por iniciativa propia. El descuento máximo autorizado solo para retención es del ${s.descuentoMaxRetencion || 0}%.`;
  }).join('\n\n---\n\n');
}

/**
 * Helper para encolar notificaciones al administrador sin interrumpir su tarea actual.
 */
export async function notificarOEncolarAdmin(db, admin, phoneId, configNegocio, tipo, titulo, detalle, clienteTelefono = null, enviarMensajeFn) {
  if (!configNegocio.adminPhone) return;

  // Guardar siempre en la cola de notificaciones
  const ref = await db.collection('cola_admin').add({
    phoneId,
    tipo, // 'venta' | 'escalacion' | 'retencion' | 'autogestion'
    titulo,
    detalle,
    clienteTelefono,
    estado: 'pendiente',
    creado_en: admin.firestore.FieldValue.serverTimestamp()
  });

  // Si el admin está ocupado (en un flujo guiado o atendiendo a otro cliente), NO interrumpir
  const estaOcupado = Boolean(configNegocio.adminState || configNegocio.adminFocus);
  if (estaOcupado) {
    console.log(`Admin ocupado. Notificación encolada (${ref.id}): ${titulo}`);
    return ref.id;
  }

  // Si está libre, enviar el aviso directo
  await enviarMensajeFn(phoneId, configNegocio.adminPhone, detalle);
  return ref.id;
}
