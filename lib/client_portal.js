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
  const contrato = clienteData.servicios?.menu_nfc || clienteData.contrato;

  if (!contrato || contrato.estado === 'cancelado') {
    await enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `👋 *Portal de Clientes Trega*\n\nAquí puedes contratar tu servicio de Menú Digital NFC de forma automática o seguir resolviendo dudas con nuestro asistente.`,
      [
        { id: 'c_contratar', title: '🚀 Contratar Servicio' },
        { id: 'c_salir', title: '💬 Seguir en Chat IA' }
      ]
    );
    return;
  }

  if (contrato.estado === 'pendiente_pago') {
    const dp = clienteData.datosPrimarios || {};
    await enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `⏳ *Orden pendiente de pago*\n\n` +
      `• Negocio: *${dp.negocio || contrato.negocio}*\n` +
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

  const dp = clienteData.datosPrimarios || {};
  const ds = contrato.datosSecundarios || {};
  const estadoTexto = contrato.estado === 'activo' ? '🟢 Activo' : '🔴 Pausado';

  const cuerpo = `🏪 *${dp.negocio || contrato.negocio}*\n` +
    `• Estado: *${estadoTexto}*\n` +
    `• Plan: ${contrato.paqueteNombre}\n` +
    `• Entrega: ${dp.direccion || dp.ciudad || '-'}\n` +
    `• Menú actual: ${ds.urlMenu || contrato.urlMenu || 'En configuración'}\n\n` +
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

    const dp = clienteData.datosPrimarios || clienteData.lead || {};
    const datosBase = {
      paqueteClave: clave,
      paqueteNombre: plan.nombre,
      mesas: plan.mesas,
      precio: plan.precio,
      negocio: dp.negocio || null,
      ciudad: dp.ciudad || null,
      giro: dp.giro || null
    };

    // Si ya tenemos el nombre del negocio del perfilamiento, saltamos directo a pedir correo
    if (datosBase.negocio) {
      await clienteRef.update({ clientState: { paso: 'c_reg_correo', datos: datosBase } });
      return enviarMensajeWhatsApp(
        phoneId,
        numeroCliente,
        `Excelente elección: *${plan.nombre}* ($${plan.precio.toLocaleString('es-MX')} MXN) para *${datosBase.negocio}*.\n\n👉 *Paso 1/3:* ¿Cuál es tu *correo electrónico* para enviarte comprobantes y accesos?`
      );
    }

    await clienteRef.update({ clientState: { paso: 'c_reg_negocio', datos: datosBase } });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `Excelente elección: *${plan.nombre}* ($${plan.precio.toLocaleString('es-MX')} MXN).\n\n👉 *Paso 1/4:* ¿Cuál es el nombre de tu negocio?`
    );
  }

  // 2. PAGO SIMULADO + APROVISIONAMIENTO AUTOMÁTICO ZERO-TOUCH
  if (opcionId === 'c_pagar_sim') {
    return ejecutarActivacionAutomatica(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData);
  }

  if (opcionId === 'c_cancelar_orden') {
    await clienteRef.update({
      'contrato.estado': 'cancelado',
      'servicios.menu_nfc.estado': 'cancelado',
      clientState: null
    });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '❌ Orden cancelada. Si deseas retomar después, solo escribe *contratar*.');
  }

  // 3. MODIFICAR DATOS DEL CONTRATO
  if (opcionId === 'c_editar_negocio') {
    await clienteRef.update({ clientState: { paso: 'c_edit_negocio' } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '✏️ Escribe el *nuevo nombre* de tu negocio (o escribe *cancelar*):');
  }

  if (opcionId === 'c_editar_url') {
    await clienteRef.update({ clientState: { paso: 'c_edit_url' } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '🔗 Envía el *nuevo enlace* al que quieres que dirijan tus mesas (ej. [https://tumenu.com](https://tumenu.com)):');
  }

  // 4. PAUSAR / REACTIVAR SERVICIO
  if (opcionId === 'c_toggle_servicio') {
    const contrato = clienteData.servicios?.menu_nfc || clienteData.contrato;
    if (!contrato) return;

    const seraPausado = contrato.estado === 'activo';
    const nuevoEstadoContrato = seraPausado ? 'pausado' : 'activo';
    const nuevoEstadoNfc = seraPausado ? 'suspendido' : 'asignado';

    await clienteRef.update({
      'contrato.estado': nuevoEstadoContrato,
      'servicios.menu_nfc.estado': nuevoEstadoContrato
    });

    const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', numeroCliente).get();
    if (!nfcSnap.empty) {
      const batch = db.batch();
      nfcSnap.docs.forEach(d => batch.update(d.ref, { estado: nuevoEstadoNfc }));
      await batch.commit();
    }

    const msgCliente = seraPausado
      ? '⏸️ Tu servicio ha sido *pausado*. Tus mesas mostrarán temporalmente el aviso de pausa. Escribe *mi cuenta* cuando quieras reactivarlo.'
      : '▶️ ¡Listo! Tu servicio ha sido *reactivado* y tus mesas ya están operando con normalidad.';
    await enviarMensajeWhatsApp(phoneId, numeroCliente, msgCliente);

    if (configNegocio.adminPhone) {
      const nombreNeg = clienteData.datosPrimarios?.negocio || contrato.negocio || numeroCliente;
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `🔔 *Autogestión de Cliente*\n• Negocio: *${nombreNeg}* (${numeroCliente})\n• Acción: ${seraPausado ? '⏸️ Pausó su servicio' : '▶️ Reactivó su servicio'}\n• Sistema: ${nfcSnap.size} tags actualizados automáticamente.`
      );
    }
    return;
  }

  // 5. CANCELAR CONTRATO DEFINITIVO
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
    const contrato = clienteData.servicios?.menu_nfc || clienteData.contrato || {};
    await clienteRef.update({
      'contrato.estado': 'cancelado',
      'servicios.menu_nfc.estado': 'cancelado',
      'servicios.menu_nfc.fecha_cancelacion': admin.firestore.FieldValue.serverTimestamp(),
      clientState: null
    });

    const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', numeroCliente).get();
    if (!nfcSnap.empty) {
      const batch = db.batch();
      nfcSnap.docs.forEach(d => batch.update(d.ref, { estado: 'suspendido' }));
      await batch.commit();
    }

    await enviarMensajeWhatsApp(phoneId, numeroCliente, '✅ Tu contrato ha sido cancelado correctamente. Gracias por haber confiado en Trega.');

    if (configNegocio.adminPhone) {
      const nombreNeg = clienteData.datosPrimarios?.negocio || contrato.negocio || numeroCliente;
      await enviarMensajeWhatsApp(
        phoneId,
        configNegocio.adminPhone,
        `🛑 *Baja de Contrato (Autogestión)*\n• Negocio: *${nombreNeg}*\n• ✅ Hecho: Contrato cancelado y ${nfcSnap.size} tags suspendidos.\n• 📌 Pendiente: Recoger acrílicos y liberarlos en tu panel si aplica.`
      );
    }
    return;
  }
}

// =========================================================
// FLUJOS GUIADOS DEL CLIENTE (DATOS PRIMARIOS + SECUNDARIOS)
// =========================================================
export async function procesarPasoGuiadoCliente(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, texto) {
  const { paso, datos = {} } = clienteData.clientState;

  if (paso === 'c_reg_negocio') {
    await clienteRef.update({
      clientState: { paso: 'c_reg_correo', datos: { ...datos, negocio: texto } }
    });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, `👉 *Paso 2/4:* ¿Cuál es tu *correo electrónico* para comprobantes y accesos?`);
  }

  if (paso === 'c_reg_correo') {
    await clienteRef.update({
      clientState: { paso: 'c_reg_direccion', datos: { ...datos, correo: texto.trim() } }
    });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `👉 *Siguiente paso:* Compárteme la *dirección y colonia/ciudad* de tu negocio para coordinar la entrega de tus acrílicos:`
    );
  }

  if (paso === 'c_reg_direccion') {
    await clienteRef.update({
      clientState: { paso: 'c_reg_url', datos: { ...datos, direccion: texto.trim() } }
    });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `👉 *Último paso (Datos de tu Menú):* Si ya tienes un enlace web de tu menú, envíalo aquí, o mándanos una *foto de tu menú actual*.\n_(Si prefieres enviarlo después, escribe *pendiente*)_.`
    );
  }

  if (paso === 'c_reg_url') {
    const slug = (datos.negocio || numeroCliente).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    let urlMenu = texto.trim();
    const esImagenMenu = urlMenu.startsWith('[Imagen]');
    const menuPendiente = esImagenMenu || urlMenu.toLowerCase() === 'pendiente';

    if (menuPendiente) {
      urlMenu = `[https://trega.app/m/$](https://trega.app/m/$){slug}`;
    } else if (!urlMenu.startsWith('http://') && !urlMenu.startsWith('https://')) {
      urlMenu = 'https://' + urlMenu;
    }

    const servicioNfc = {
      negocio: datos.negocio,
      paqueteClave: datos.paqueteClave,
      paqueteNombre: datos.paqueteNombre,
      mesas: datos.mesas,
      precio: datos.precio,
      urlMenu,
      menuPendiente,
      estado: 'pendiente_pago',
      datosSecundarios: {
        urlMenu,
        menuPendiente,
        logoRecibido: false,
        menuRecibido: esImagenMenu || !menuPendiente
      },
      creado_en: admin.firestore.FieldValue.serverTimestamp()
    };

    await clienteRef.update({
      esLead: true,
      'datosPrimarios.negocio': datos.negocio,
      'datosPrimarios.correo': datos.correo,
      'datosPrimarios.direccion': datos.direccion,
      'lead.negocio': datos.negocio,
      'lead.mesas': datos.mesas,
      'lead.interes': datos.paqueteNombre,
      'servicios.menu_nfc': servicioNfc,
      contrato: servicioNfc,
      clientState: null
    });

    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `📋 *Resumen de tu Orden*\n\n` +
      `• Negocio: *${datos.negocio}*\n` +
      `• Correo: ${datos.correo}\n` +
      `• Entrega: ${datos.direccion}\n` +
      `• Plan: *${datos.paqueteNombre}*\n` +
      `• Total arranque: *$${datos.precio.toLocaleString('es-MX')} MXN*\n\n` +
      `⏱️ *Tiempos estimados:* Menú digital en 24–48 h | Entrega de acrílicos en 5 a 7 días hábiles.\n\n` +
      `Toca el botón para completar tu pago y activar tu servicio:`,
      [
        { id: 'c_pagar_sim', title: '💳 Pagar Ahora (Sim)' },
        { id: 'c_cancelar_orden', title: '❌ Cancelar' }
      ]
    );
  }

  if (paso === 'c_edit_negocio') {
    await clienteRef.update({
      'datosPrimarios.negocio': texto,
      'contrato.negocio': texto,
      'servicios.menu_nfc.negocio': texto,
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
      'servicios.menu_nfc.urlMenu': nuevaUrl,
      'servicios.menu_nfc.datosSecundarios.urlMenu': nuevaUrl,
      'servicios.menu_nfc.datosSecundarios.menuPendiente': false,
      clientState: null
    });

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
  const contrato = clienteData.servicios?.menu_nfc || clienteData.contrato;
  const dp = clienteData.datosPrimarios || {};
  if (!contrato) return;

  const nombreNegocio = dp.negocio || contrato.negocio || numeroCliente;
  const direccionEntrega = dp.direccion || dp.ciudad || 'Sin dirección';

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
        negocioNombre: nombreNegocio,
        urlDestino: contrato.urlMenu,
        asignado_en: admin.firestore.FieldValue.serverTimestamp()
      });
      ids.push(`#${doc.id}`);
    });
    await batch.commit();

    reporteHardwareAdmin = `• Hardware: *${ids.length} tags asignados* (${ids[0]} al ${ids[ids.length - 1]})\n• Destino: ${contrato.urlMenu}`;
    pendientesAdmin.push(`Imprimir insertos gráficos (${ids[0]} al ${ids[ids.length - 1]}) y armar acrílicos.`);
  } else {
    reporteHardwareAdmin = `• ⚠️ Stock insuficiente (disponibles: ${disponibles.length}, requeridos: ${contrato.mesas}).`;
    pendientesAdmin.push(`Crear ${contrato.mesas - disponibles.length} tags en Hardware y asignarlos desde su Ficha 360°.`);
  }

  if (contrato.menuPendiente) {
    pendientesAdmin.push('Cargar/generar menú digital del cliente.');
  }
  pendientesAdmin.push(`Entregar en: *${direccionEntrega}*.`);

  await clienteRef.update({
    'contrato.estado': 'activo',
    'contrato.fecha_pago': admin.firestore.FieldValue.serverTimestamp(),
    'servicios.menu_nfc.estado': 'activo',
    'servicios.menu_nfc.fecha_pago': admin.firestore.FieldValue.serverTimestamp(),
    clientState: null
  });

  // Mensaje limpio al cliente (tiempos holgados + solicitud de logo/menú si falta)
  const extraDatos = contrato.menuPendiente
    ? `\n\n📸 *Siguiente paso:* Envíame por este chat tu *logotipo* (y fotos de tu menú si aún no las envías) para dejar tu versión digital lista en 24–48 horas.`
    : '';

  await enviarMensajeWhatsApp(
    phoneId,
    numeroCliente,
    `🎉 *¡Pago confirmado y servicio activado!*\n\n` +
    `Tu cuenta para *${nombreNegocio}* (${contrato.paqueteNombre}) ya está activa.\n` +
    `📦 Tus acrílicos NFC se entregarán en *${direccionEntrega}* en un plazo estimado de *5 a 7 días hábiles*.` +
    `${extraDatos}\n\n_Escribe *mi cuenta* en cualquier momento para gestionar tu servicio._`
  );

  if (configNegocio.adminPhone) {
    const listaPendientes = pendientesAdmin.map((p, i) => `${i + 1}. ${p}`).join('\n');
    await enviarMensajeWhatsApp(
      phoneId,
      configNegocio.adminPhone,
      `💰 *¡NUEVA VENTA ZERO-TOUCH!*\n\n` +
      `🏪 *Cliente:* ${nombreNegocio} (${numeroCliente})\n` +
      `📧 *Correo:* ${dp.correo || '-'}\n` +
      `📍 *Entrega:* ${direccionEntrega}\n` +
      `📦 *Plan:* ${contrato.paqueteNombre} — *$${contrato.precio.toLocaleString('es-MX')} MXN*\n\n` +
      `✅ *Hecho automáticamente:*\n` +
      `• Pago confirmado y contrato activado.\n` +
      `${reporteHardwareAdmin}\n\n` +
      `📌 *Pendiente para ti:*\n${listaPendientes}`
    );
  }
}
