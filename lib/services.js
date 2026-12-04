// =========================================================
// GESTOR CENTRAL DE SERVICIOS Y TARIFAS (FUENTE ÚNICA)
// =========================================================

export const SERVICIO_DEFAULT_NFC = {
  nombre: 'Menú Digital NFC',
  activo: true,
  tipoTarifa: 'ambos',
  costoMensual: 299,
  descuentoMaxRetencion: 20,
  permiteMedida: true,
  reglasMedida: 'Cotización a la medida disponible a partir de 1 unidad o más de 20 mesas. Preguntar cuántas mesas necesita y escalar si supera 20.',
  tiemposEntrega: 'Menú digital listo en 24 a 48 horas | Acrílicos físicos entregados en 5 a 7 días hábiles.',
  condiciones: 'Incluye diseño inicial, hospedaje web, actualizaciones de precios/platillos y soporte por WhatsApp. Sin plazos forzosos.',
  paquetes: {
    demo: {
      nombre: 'Prueba (3 mesas)',
      mesas: 3,
      tipoTarifa: 'ambos',
      precioInicial: 990,
      costoMensual: 299,
      justificacion: 'Ideal para probar la tecnología en tus mesas principales.'
    },
    inicial: {
      nombre: 'Inicial (10 mesas)',
      mesas: 10,
      tipoTarifa: 'ambos',
      precioInicial: 2490,
      costoMensual: 299,
      justificacion: 'Incluye 1er mes de mantenimiento sin costo.'
    },
    restaurante: {
      nombre: 'Restaurante (20 mesas)',
      mesas: 20,
      tipoTarifa: 'ambos',
      precioInicial: 3990,
      costoMensual: 299,
      justificacion: 'Mejor costo por mesa y prioridad en actualizaciones.'
    }
  }
};

export async function obtenerServicios(db, soloActivos = true) {
  const snap = await db.collection('servicios_catalogo').get();

  if (snap.empty) {
    await db.collection('servicios_catalogo').doc('menu_nfc').set(SERVICIO_DEFAULT_NFC);
    return [{ id: 'menu_nfc', ...SERVICIO_DEFAULT_NFC }];
  }

  const lista = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return soloActivos ? lista.filter(s => s.activo !== false) : lista;
}

export async function obtenerServicioPorId(db, servicioId = 'menu_nfc') {
  const doc = await db.collection('servicios_catalogo').doc(servicioId).get();
  if (doc.exists) return { id: doc.id, ...doc.data() };

  await db.collection('servicios_catalogo').doc('menu_nfc').set(SERVICIO_DEFAULT_NFC);
  return { id: 'menu_nfc', ...SERVICIO_DEFAULT_NFC };
}

export function formatearCatalogoParaIA(servicios) {
  if (!servicios || servicios.length === 0) {
    return 'No hay servicios activos configurados actualmente.';
  }

  return servicios.map(s => {
    const listaPaquetes = Object.entries(s.paquetes || {})
      .map(([, p]) => {
        const esquema = p.tipoTarifa || s.tipoTarifa || 'ambos';
        const mensual = p.costoMensual ?? s.costoMensual ?? 0;
        let cobro = '';
        if (esquema === 'inicial') cobro = `$${p.precioInicial} MXN pago único (sin mensualidad)`;
        else if (esquema === 'mensual') cobro = `Sin pago inicial, solo $${mensual} MXN/mes`;
        else cobro = `$${p.precioInicial} MXN inicial + $${mensual} MXN/mes`;

        const nota = p.justificacion ? ` | Detalle: ${p.justificacion}` : '';
        return `  - ${p.nombre} (${p.mesas} uds): ${cobro}${nota}`;
      })
      .join('\n');

    const bloqueMedida = s.permiteMedida
      ? `- Contratación a la medida: SÍ (${s.reglasMedida || 'Disponible según necesidades del cliente'})`
      : '- Contratación a la medida: NO (solo por paquete)';

    return `SERVICIO: ${s.nombre} (ID: ${s.id})
- Paquetes disponibles:
${listaPaquetes || '  (Sin paquetes configurados)'}
${bloqueMedida}
- Tiempos de entrega: ${s.tiemposEntrega}
- Condiciones: ${s.condiciones}
- Política de descuentos: NUNCA ofrezcas descuentos ni pruebas gratis por iniciativa propia. Descuento máximo autorizado solo para retención: ${s.descuentoMaxRetencion || 0}%.`;
  }).join('\n\n---\n\n');
}

export async function notificarOEncolarAdmin(db, admin, phoneId, configNegocio, tipo, titulo, detalle, clienteTelefono = null, enviarMensajeFn) {
  if (!configNegocio.adminPhone) return;

  const ref = await db.collection('cola_admin').add({
    phoneId,
    tipo,
    titulo,
    detalle,
    clienteTelefono,
    estado: 'pendiente',
    creado_en: admin.firestore.FieldValue.serverTimestamp()
  });

  const estaOcupado = Boolean(configNegocio.adminState || configNegocio.adminFocus);
  if (estaOcupado) {
    console.log(`Admin ocupado. Notificación encolada (${ref.id}): ${titulo}`);
    return ref.id;
  }

  await enviarMensajeFn(phoneId, configNegocio.adminPhone, detalle);
  return ref.id;
}
