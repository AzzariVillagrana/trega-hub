import {
  enviarMensajeWhatsApp,
  enviarListaWhatsApp,
  enviarBotonesWhatsApp
} from './whatsapp.js';

const PAQUETES = {
  demo: { nombre: 'Paquete Prueba (3 mesas)', mesas: 3, precio: 990 },
  inicial: { nombre: 'Paquete Inicial (10 mesas)', mesas: 10, precio: 2490 },
  restaurante: { nombre: 'Paquete Restaurante (20 mesas)', mesas: 20, precio: 3990 }
};

// =========================================================
// MENÚ PRINCIPAL DEL CLIENTE ("mi cuenta" / "contratar")
// =========================================================
export async function enviarMenuCliente(phoneId, numeroCliente, clienteData) {
  const contrato = clienteData.contrato;

  // Si aún no tiene contrato activo o pausado -> ofrecer contratación
  if (!contrato || contrato.estado === 'cancelado') {
    await enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `👋 *Portal de Clientes Trega*\n\nAquí puedes contratar tu servicio de Menú Digital NFC de forma 100% automática o resolver dudas con nuestro asistente.`,
      [
        { id: 'c_contratar', title: '🚀 Contratar Servicio' },
        { id: 'c_salir', title: '💬 Seguir en Chat IA' }
      ]
    );
    return;
  }

  // Si tiene un pago pendiente
  if (contrato.estado === 'pendiente_pago') {
    await enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `⏳ *Orden pendiente de pago*\n\n` +
      `• Negocio: *${contrato.negocio}*\n` +
      `• Plan: *${contrato.paqueteNombre}*\n` +
      `• Total arranque: *$${contrato.precio.toLocaleString('es-MX')} MXN*\n\n` +
      `Confirma tu pago para activar el servicio y comenzar la producción:`,
      [
        { id: 'c_pagar_sim', title: '💳 Pagar Ahora (Sim)' },
        { id: 'c_cancelar_orden', title: '❌ Cancelar Orden' }
      ]
    );
    return;
  }

  // Si ya es cliente activo o pausado -> Portal de Autogestión
  const estadoTexto = contrato.estado === 'activo' ? '🟢 Activo' : '🔴 Pausado';
  const cuerpo = `🏪 *${contrato.negocio}*\n` +
    `• Estado: *${estadoTexto}*\n` +
    `• Plan: ${contrato.paqueteNombre}\n` +
    `• Ciudad: ${contrato.ciudad}\n` +
    `• Enlace actual: ${contrato.urlMenu || 'En configuración'}\n\n` +
    `Selecciona qué deseas gestionar de tu cuenta:`;

  const secciones = [
    {
      title: 'Mi Servicio',
      rows: [
        { id: 'c_editar_negocio', title: '✏️ Cambiar nombre', description: 'Actualizar nombre comercial de tu negocio' },
        { id: 'c_editar_url', title: '🔗 Actualizar menú', description: 'Cambiar el enlace al que apuntan tus mesas' },
        {
          id: 'c_toggle_servicio',
          title: contrato.estado === 'activo' ? '⏸️ Pausar servicio' : '▶️ Reactivar servicio',
          description: contrato.estado === 'activo' ? 'Suspender temporalmente tus menús' : 'Restablecer acceso a tus menús'
        },
        { id: 'c_cancelar_contrato', title: '🛑 Cancelar contrato', description: 'Dar de baja definitiva tu suscripción' }
      ]
    }
  ];

  await enviarListaWhatsApp(
    phoneId,
    numeroCliente,
    'Portal de Clientes Trega',
    cuerpo,
    'Autogestión 24/7',
    'Gestionar Cuenta',
    secciones
  );
}

// =========================================================
// PROCESAR BOTONES Y LISTAS DEL CLIENTE
// =========================================================
export async function procesarOpcionCliente(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, opcionId) {
  if (opcionId === 'c_salir') {
    await clienteRef.update({ clientState: null });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, 'Perfecto, dime en qué te puedo ayudar. Cuando quieras abrir tu portal solo escribe *mi cuenta*.');
  }

  // 1. INICIAR CONTRATACIÓN
  if (opcionId === 'c_contratar') {
    await clienteRef.update({ clientState: null });
    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `🚀 *Contratación Automática*\n\nSelecciona el paquete que mejor se adapte a tus mesas:`,
      [
        { id: 'c_plan_demo', title: 'Prueba (3 mesas)' },
        { id: 'c_plan_inicial', title: 'Inicial (10 mesas)' },
        { id: 'c_plan_restaurante', title: 'Restaurante (20)' }
      ]
    );
  }

  if (opcionId.startsWith('c_plan_')) {
    const clave = opcionId.replace('c_plan_', '');
    const plan = PAQUETES[clave];
    if (!plan) return;

    await clienteRef.update({
      clientState: {
        paso: 'c_reg_negocio',
        datos: { paqueteClave: clave, paqueteNombre: plan.nombre, mesas: plan.mesas, precio: plan.precio }
      }
    });

    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `Excelente elección: *${plan.nombre}* ($${plan.precio.toLocaleString('es-MX')} MXN).\n\n👉 *Paso 1/3:* ¿Cuál es el nombre de tu restaurante o negocio?`
    );
  }

  // 2. PAGO SIMULADO + APROVISIONAMIENTO AUTOMÁTICO ZERO-TOUCH
  if (opcionId === 'c_pagar_sim') {
    return ejecutarActivacionAutomatica(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData);
  }

  if (opcionId === 'c_cancelar_orden') {
    await clienteRef.update({ 'contrato.estado': 'cancelado', clientState: null });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '❌ Orden cancelada. Si deseas retomar después, solo escribe *contratar*.');
  }

  // 3. MODIFICAR DATOS DEL CONTRATO
  if (opcionId === 'c_editar_negocio') {
    await clienteRef.update({ clientState: { paso: 'c_edit_negocio' } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '✏️ Escribe el *nuevo nombre* de tu negocio (o escribe *cancelar*):');
  }

  if (opcionId === 'c_editar_url') {
    await clienteRef.update({ clientState: { paso: 'c_edit_url' } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '🔗 Envía el *nuevo enlace* al que quieres que dirijan tus mesas (ej. https://tumenu.com):');
  }

  // 4. PAUSAR / REACTIVAR SERVICIO (SIN INTERVENCIÓN HUMANA)
  if (opcionId === 'c_toggle_servicio') {
    const contrato = clienteData.contrato;
    if (!contrato) return;

    const seraPausado = contrato.estado === 'activo';
    const nuevoEstadoContrato = seraPausado ? 'pausado' : 'activo';
    const nuevoEstadoNfc = seraPausado ? 'suspendido' : 'asignado';

    await clienteRef.update({ 'contrato.estado': nuevoEstadoContrato });

    const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', numeroCliente).get();
    if (!nfcSnap.empty) {
      const batch = db.batch();
      nfcSnap.docs.forEach(d => batch.update(d.ref, { estado: nuevoEstadoNfc }));
      await batch.commit();
    }

    // Notificar al cliente
    const msgCliente = seraPausado
      ? '⏸️ Tu servicio ha sido *pausado*. Tus mesas mostrarán temporalmente el aviso de pausa. Escribe *mi cuenta* cuando quieras reactivarlo.'
      : '▶️ ¡Listo! Tu servicio ha sido *reactivado* y tus mesas ya están operando con normalidad.';
    await enviarMensajeWhatsApp(phoneId, numeroCliente, msgCliente);

    // Notificar al admin (solo informativo)
    if (configNegocio.adminPhone) {
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `🔔 *Autogestión de Cliente*\n• Negocio: *${contrato.negocio}* (${numeroCliente})\n• Acción: ${seraPausado ? '⏸️ Pausó su servicio' : '▶️ Reactivó su servicio'}\n• Sistema: ${nfcSnap.size} tags actualizados automáticamente.`
      );
    }
    return;
  }

  // 5. CANCELAR CONTRATO DEFINITIVO (LIBERA HARDWARE AUTOMÁTICAMENTE)
  if (opcionId === 'c_cancelar_contrato') {
    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      '⚠️ ¿Seguro que deseas *cancelar definitivamente* tu contrato? Tus menús dejarán de funcionar de inmediato.',
      [
        { id: 'c_confirmar_baja', title: '🛑 Sí, cancelar' },
        { id: 'c_salir', title: '↩️ No, conservar' }
      ]
    );
  }

  if (opcionId === 'c_confirmar_baja') {
    const contrato = clienteData.contrato || {};
    await clienteRef.update({
      'contrato.estado': 'cancelado',
      'contrato.fecha_cancelacion': admin.firestore.FieldValue.serverTimestamp(),
      clientState: null
    });

    // Suspender sus tags automáticamente
    const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', numeroCliente).get();
    if (!nfcSnap.empty) {
      const batch = db.batch();
      nfcSnap.docs.forEach(d => batch.update(d.ref, { estado: 'suspendido' }));
      await batch.commit();
    }

    await enviarMensajeWhatsApp(phoneId, numeroCliente, '✅ Tu contrato ha sido cancelado correctamente. Gracias por haber confiado en Trega.');

    if (configNegocio.adminPhone) {
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `🛑 *Baja de Contrato (Autogestión)*\n• Negocio: *${contrato.negocio || numeroCliente}*\n• ✅ Hecho: Contrato cancelado y ${nfcSnap.size} tags suspendidos.\n• 📌 Pendiente: Recoger acrílicos y liberarlos en tu panel si aplica.`
      );
    }
    return;
  }
}

// =========================================================
// FLUJOS GUIADOS DEL CLIENTE (RESPUESTAS DE TEXTO)
// =========================================================
export async function procesarPasoGuiadoCliente(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, texto) {
  const { paso, datos = {} } = clienteData.clientState;

  if (paso === 'c_reg_negocio') {
    await clienteRef.update({
      clientState: { paso: 'c_reg_ciudad', datos: { ...datos, negocio: texto } }
    });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, `👉 *Paso 2/3:* ¿En qué ciudad se ubica *${texto}*?`);
  }

  if (paso === 'c_reg_ciudad') {
    await clienteRef.update({
      clientState: { paso: 'c_reg_url', datos: { ...datos, ciudad: texto } }
    });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `👉 *Paso 3/3:* Si ya tienes un enlace de tu menú actual, envíalo aquí.\n_(Si aún no tienes uno y quieres que Trega lo genere, escribe *pendiente*)_.`
    );
  }

  if (paso === 'c_reg_url') {
    const slug = datos.negocio.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    let urlMenu = texto.trim();
    const menuPendiente = urlMenu.toLowerCase() === 'pendiente';

    if (menuPendiente) {
      urlMenu = `https://trega.app/m/${slug || numeroCliente}`;
    } else if (!urlMenu.startsWith('http://') && !urlMenu.startsWith('https://')) {
      urlMenu = 'https://' + urlMenu;
    }

    const nuevoContrato = {
      negocio: datos.negocio,
      ciudad: datos.ciudad,
      paqueteClave: datos.paqueteClave,
      paqueteNombre: datos.paqueteNombre,
      mesas: datos.mesas,
      precio: datos.precio,
      urlMenu,
      menuPendiente,
      estado: 'pendiente_pago',
      creado_en: admin.firestore.FieldValue.serverTimestamp()
    };

    await clienteRef.update({
      contrato: nuevoContrato,
      esLead: true,
      'lead.negocio': datos.negocio,
      'lead.ciudad': datos.ciudad,
      'lead.mesas': datos.mesas,
      'lead.interes': datos.paqueteNombre,
      clientState: null
    });

    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `📋 *Resumen de tu Orden*\n\n` +
      `• Negocio: *${datos.negocio}*\n` +
      `• Ciudad: ${datos.ciudad}\n` +
      `• Plan: *${datos.paqueteNombre}*\n` +
      `• Total arranque: *$${datos.precio.toLocaleString('es-MX')} MXN*\n\n` +
      `Toca el botón para completar tu pago y activar el servicio automáticamente:`,
      [
        { id: 'c_pagar_sim', title: '💳 Pagar Ahora (Sim)' },
        { id: 'c_cancelar_orden', title: '❌ Cancelar' }
      ]
    );
  }

  if (paso === 'c_edit_negocio') {
    await clienteRef.update({
      'contrato.negocio': texto,
      'lead.negocio': texto,
      clientState: null
    });

    const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', numeroCliente).get();
    if (!nfcSnap.empty) {
      const batch = db.batch();
      nfcSnap.docs.forEach(d => batch.update(d.ref, { negocioNombre: texto }));
      await batch.commit();
    }

    return enviarMensajeWhatsApp(phoneId, numeroCliente, `✅ Nombre actualizado a *${texto}*. Escribe *mi cuenta* para volver a tu portal.`);
  }

  if (paso === 'c_edit_url') {
    let nuevaUrl = texto.trim();
    if (!nuevaUrl.startsWith('http://') && !nuevaUrl.startsWith('https://')) nuevaUrl = 'https://' + nuevaUrl;

    await clienteRef.update({
      'contrato.urlMenu': nuevaUrl,
      'contrato.menuPendiente': false,
      clientState: null
    });

    // Actualizar automáticamente todos sus tags NFC en Firestore
    const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', numeroCliente).get();
    if (!nfcSnap.empty) {
      const batch = db.batch();
      nfcSnap.docs.forEach(d => batch.update(d.ref, { urlDestino: nuevaUrl }));
      await batch.commit();
    }

    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `✅ Enlace actualizado a *${nuevaUrl}*. Todos tus acrílicos ya redirigen automáticamente a tu nuevo menú.`
    );
  }

  await clienteRef.update({ clientState: null });
}

// =========================================================
// MOTOR ZERO-TOUCH: ACTIVACIÓN Y ORDEN DE PRODUCCIÓN AL ADMIN
// =========================================================
async function ejecutarActivacionAutomatica(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData) {
  const contrato = clienteData.contrato;
  if (!contrato) return;

  // 1. Buscar hardware disponible en inventario_nfc
  const dispSnap = await db.collection('inventario_nfc').where('estado', '==', 'disponible').get();
  const disponibles = dispSnap.docs.sort((a, b) => a.id.localeCompare(b.id));

  let reporteHardwareAdmin = '';
  let pendientesAdmin = [];

  if (disponibles.length >= contrato.mesas) {
    const seleccionados = disponibles.slice(0, contrato.mesas);
    const batch = db.batch();
    const ids = [];

    seleccionados.forEach(doc => {
      batch.update(doc.ref, {
        estado: 'asignado',
        clienteTelefono: numeroCliente,
        negocioNombre: contrato.negocio,
        urlDestino: contrato.urlMenu,
        asignado_en: admin.firestore.FieldValue.serverTimestamp()
      });
      ids.push(`#${doc.id}`);
    });
    await batch.commit();

    reporteHardwareAdmin = `• Hardware: *${ids.length} tags asignados* (${ids[0]} al ${ids[ids.length - 1]})\n• Destino: ${contrato.urlMenu}`;
    pendientesAdmin.push(`Imprimir insertos gráficos (QR de ${ids[0]} al ${ids[ids.length - 1]}) y armar acrílicos.`);
  } else {
    reporteHardwareAdmin = `• ⚠️ Stock insuficiente (disponibles: ${disponibles.length}, requeridos: ${contrato.mesas}).`;
    pendientesAdmin.push(`Crear ${contrato.mesas - disponibles.length} tags en Hardware y asignarlos desde su Ficha 360°.`);
  }

  if (contrato.menuPendiente) {
    pendientesAdmin.push('Cargar/generar menú digital del cliente.');
  }
  pendientesAdmin.push(`Coordinar entrega física en *${contrato.ciudad}*.`);

  // 2. Activar contrato en Firestore
  await clienteRef.update({
    'contrato.estado': 'activo',
    'contrato.fecha_pago': admin.firestore.FieldValue.serverTimestamp(),
    clientState: null
  });

  // 3. Respuesta limpia al cliente (SIN QRs ni tecnicismos)
  await enviarMensajeWhatsApp(
    phoneId,
    numeroCliente,
    `🎉 *¡Pago confirmado y servicio activado!*\n\n` +
    `Tu cuenta para *${contrato.negocio}* (${contrato.paqueteNombre}) ya está registrada en nuestro sistema.\n\n` +
    `Nuestro equipo ya recibió la orden para preparar tus acrílicos en *${contrato.ciudad}*. ` +
    `Cuando quieras actualizar tu enlace o gestionar tu servicio, solo escribe *mi cuenta*.`
  );

  // 4. Notificación operativa completa al Administrador
  if (configNegocio.adminPhone) {
    const listaPendientes = pendientesAdmin.map((p, i) => `${i + 1}. ${p}`).join('\n');
    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `💰 *¡NUEVA VENTA ZERO-TOUCH!*\n\n` +
      `🏪 *Cliente:* ${contrato.negocio} (${numeroCliente})\n` +
      `📦 *Plan:* ${contrato.paqueteNombre} — *$${contrato.precio.toLocaleString('es-MX')} MXN*\n\n` +
      `✅ *Hecho automáticamente:*\n` +
      `• Pago confirmado y contrato activado.\n` +
      `${reporteHardwareAdmin}\n\n` +
      `📌 *Pendiente para ti:*\n${listaPendientes}`
    );
  }
}
