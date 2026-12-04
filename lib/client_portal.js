import {
  enviarMensajeWhatsApp,
  enviarListaWhatsApp,
  enviarBotonesWhatsApp
} from './whatsapp.js';
import {
  obtenerServicioPorId,
  notificarOEncolarAdmin
} from './services.js';

// =========================================================
// MENÚ PRINCIPAL DEL CLIENTE ("mi cuenta" / "contratar")
// =========================================================
export async function enviarMenuCliente(db, phoneId, numeroCliente, clienteData = {}) {
  const contrato = clienteData?.servicios?.menu_nfc || clienteData?.contrato;

  // 1. Sin contrato o cancelado -> Ofrecer contratación
  if (!contrato || contrato.estado === 'cancelado') {
    await enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `👋 *Portal de Clientes Trega*\n\nAquí puedes configurar y contratar tu servicio de Menú Digital NFC de forma automática o seguir resolviendo dudas con nuestro asistente.`,
      [
        { id: 'c_contratar', title: '🚀 Contratar Servicio' },
        { id: 'c_salir', title: '💬 Seguir en Chat IA' }
      ]
    );
    return;
  }

  // 2. Orden lista para pago (ya tiene todos los datos previos)
  if (contrato.estado === 'pendiente_pago') {
    const dp = clienteData.datosPrimarios || {};
    const srv = await obtenerServicioPorId(db, 'menu_nfc');
    const textoTarifa = formatearTarifaResumen(srv, contrato.precio);

    await enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `📋 *Resumen y Condiciones de tu Orden*\n\n` +
      `• Negocio: *${dp.negocio || contrato.negocio}*\n` +
      `• Plan: *${contrato.paqueteNombre}*\n` +
      `• Inversión: ${textoTarifa}\n` +
      `• Entrega: ${dp.direccion || dp.ciudad || '-'}\n` +
      `• Tiempos: ${srv.tiemposEntrega}\n` +
      `• Condiciones: ${srv.condiciones}\n\n` +
      `Al confirmar, activamos tu producción de inmediato:`,
      [
        { id: 'c_pagar_sim', title: '✅ Acepto y Pagar' },
        { id: 'c_cancelar_orden', title: '❌ Cancelar Orden' }
      ]
    );
    return;
  }

  // 3. Cliente Activo -> Autogestión de Negocio (Cero tecnicismos, sin pausa accidental)
  const dp = clienteData.datosPrimarios || {};
  const cuerpo = `🏪 *${dp.negocio || contrato.negocio}*\n` +
    `• Servicio: *🟢 Activo*\n` +
    `• Plan: ${contrato.paqueteNombre}\n` +
    `• Entrega/Local: ${dp.direccion || dp.ciudad || '-'}\n\n` +
    `¿Qué deseas gestionar hoy en tu servicio?`;

  const secciones = [
    {
      title: 'Mi Servicio',
      rows: [
        { id: 'c_act_menu', title: '🍔 Actualizar menú', description: 'Cambiar precios, platillos o promociones' },
        { id: 'c_act_redes', title: '📱 Redes y horarios', description: 'Actualizar redes sociales, WhatsApp o WiFi' },
        { id: 'c_mas_acrilicos', title: '➕ Pedir más acrílicos', description: 'Solicitar unidades adicionales para mesas' },
        { id: 'c_retencion_inicio', title: '⚙️ Mi suscripción', description: 'Ajustes de plan o solicitud de baja' }
      ]
    }
  ];

  await enviarListaWhatsApp(
    phoneId,
    numeroCliente,
    'Portal de Clientes Trega',
    cuerpo,
    'Autogestión 24/7',
    'Gestionar Servicio',
    secciones
  );
}

// =========================================================
// ENTRADA INTELIGENTE DESDE GEMINI (CERO PASOS REPETIDOS)
// =========================================================
export async function iniciarContratacionDirecta(db, phoneId, numeroCliente, clienteRef, clienteData = {}) {
  const contrato = clienteData?.servicios?.menu_nfc || clienteData?.contrato;

  // Si ya tiene contrato activo o pendiente de pago, abrir su menú normal
  if (contrato && contrato.estado !== 'cancelado') {
    return enviarMenuCliente(db, phoneId, numeroCliente, clienteData);
  }

  const srv = await obtenerServicioPorId(db, 'menu_nfc');
  const interes = (clienteData?.lead?.interes || '').toLowerCase();

  // Buscar si el cliente ya eligió un paquete en el chat con Gemini
  let claveDetectada = null;
  if (interes) {
    for (const [key, p] of Object.entries(srv.paquetes || {})) {
      const nombreLower = (p.nombre || '').toLowerCase();
      if (
        interes.includes(key.toLowerCase()) ||
        nombreLower.includes(interes) ||
        interes.includes(nombreLower.split(' ')[0])
      ) {
        claveDetectada = key;
        break;
      }
    }
  }

  // Si ya sabemos qué paquete quiere -> saltar directo al Onboarding (pedir correo)
  if (claveDetectada) {
    const plan = srv.paquetes[claveDetectada];
    const dp = clienteData?.datosPrimarios || clienteData?.lead || {};
    const datosBase = {
      paqueteClave: claveDetectada,
      paqueteNombre: plan.nombre,
      mesas: plan.mesas,
      precio: plan.precioInicial,
      negocio: dp.negocio || null,
      correo: dp.correo || null,
      direccion: dp.direccion || null
    };
    return avanzarPasoOnboarding(clienteRef, phoneId, numeroCliente, datosBase);
  }

  // Si aún no elige paquete -> mostrar directo los paquetes (sin botón intermedio)
  const botones = Object.entries(srv.paquetes || {}).slice(0, 3).map(([key, p]) => ({
    id: `c_plan_${key}`,
    title: p.nombre.slice(0, 20)
  }));

  const detallePaquetes = Object.entries(srv.paquetes || {})
    .map(([, p]) => `• *${p.nombre}:* $${p.precioInicial.toLocaleString('es-MX')} MXN`)
    .join('\n');

  return enviarBotonesWhatsApp(
    phoneId,
    numeroCliente,
    `🚀 *Selecciona el paquete ideal para tus mesas:*\n\n${detallePaquetes}`,
    botones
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

  // 1. INICIAR CONTRATACIÓN (LEE PAQUETES DINÁMICOS DE FIRESTORE)
  if (opcionId === 'c_contratar') {
    await clienteRef.update({ clientState: null });
    const srv = await obtenerServicioPorId(db, 'menu_nfc');
    const botones = Object.entries(srv.paquetes || {}).slice(0, 3).map(([key, p]) => ({
      id: `c_plan_${key}`,
      title: p.nombre.slice(0, 20)
    }));

    const detallePaquetes = Object.entries(srv.paquetes || {})
      .map(([, p]) => `• *${p.nombre}:* $${p.precioInicial.toLocaleString('es-MX')} MXN`)
      .join('\n');

    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `🚀 *Configuración de tu Servicio*\n\n${detallePaquetes}\n\nSelecciona el paquete ideal para tus mesas:`,
      botones
    );
  }

  if (opcionId.startsWith('c_plan_')) {
    const clave = opcionId.replace('c_plan_', '');
    const srv = await obtenerServicioPorId(db, 'menu_nfc');
    const plan = srv.paquetes?.[clave];
    if (!plan) return;

    const dp = clienteData.datosPrimarios || clienteData.lead || {};
    const datosBase = {
      paqueteClave: clave,
      paqueteNombre: plan.nombre,
      mesas: plan.mesas,
      precio: plan.precioInicial,
      negocio: dp.negocio || null,
      correo: dp.correo || null,
      direccion: dp.direccion || null
    };

    return avanzarPasoOnboarding(clienteRef, phoneId, numeroCliente, datosBase);
  }

  // 2. PAGO CONFIRMADO -> ZERO-TOUCH (POST-PAGO = SOLO RESULTADOS)
  if (opcionId === 'c_pagar_sim') {
    return ejecutarActivacionAutomatica(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData);
  }

  if (opcionId === 'c_cancelar_orden') {
    await clienteRef.update({
      'contrato.estado': 'cancelado',
      'servicios.menu_nfc.estado': 'cancelado',
      clientState: null
    });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, '❌ Orden cancelada. Cuando desees retomarla solo escribe *contratar*.');
  }

  // 3. AUTOGESTIÓN DE NEGOCIO (SIN TECNICISMOS)
  if (opcionId === 'c_act_menu') {
    await clienteRef.update({ clientState: { paso: 'c_envio_act_menu', datos: {} } });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      '🍔 *Actualizar Menú o Precios*\n\nEnvíame por texto o foto los cambios que quieres aplicar (o escribe *cancelar*):'
    );
  }

  if (opcionId === 'c_act_redes') {
    await clienteRef.update({ clientState: { paso: 'c_envio_act_redes', datos: {} } });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      '📱 *Redes Sociales, Horarios o WiFi*\n\nEscribe los datos nuevos que quieres mostrar en tu menú (o escribe *cancelar*):'
    );
  }

  if (opcionId === 'c_mas_acrilicos') {
    await clienteRef.update({ clientState: { paso: 'c_envio_mas_acrilicos', datos: {} } });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      '➕ *Acrílicos Adicionales*\n\n¿Cuántos acrílicos NFC extra necesitas para tus mesas? (escribe el número o *cancelar*):'
    );
  }

  // 4. ESCUDO DE RETENCIÓN (NUNCA CANCELA AL PRIMER INTENTO)
  if (opcionId === 'c_retencion_inicio') {
    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      '⚙️ *Gestionar Suscripción*\n\nAntes de procesar cualquier cambio, cuéntanos cuál es el motivo principal para poder ayudarte mejor:',
      [
        { id: 'c_ret_precio', title: '💰 Costo / Presupuesto' },
        { id: 'c_ret_uso', title: '📉 Poco uso / Fallas' },
        { id: 'c_ret_otro', title: '🚪 Cerré / Otro motivo' }
      ]
    );
  }

  if (opcionId === 'c_ret_precio') {
    const srv = await obtenerServicioPorId(db, 'menu_nfc');
    const descMax = srv.descuentoMaxRetencion || 0;

    if (descMax > 0) {
      return enviarBotonesWhatsApp(
        phoneId,
        numeroCliente,
        `🛡️ *Queremos seguir impulsando tu negocio*\n\nEntendemos que cuidar los costos es clave. Podemos aplicarte un *${descMax}% de descuento preferencial* en tus próximas mensualidades para que no pierdas tu menú digital ni tus acrílicos.\n\n¿Te gustaría activar este beneficio?`,
        [
          { id: 'c_ret_aceptar_desc', title: `✅ Aceptar ${descMax}% OFF` },
          { id: 'c_ret_insistir', title: '🛑 Prefiero cancelar' }
        ]
      );
    }
    return escalarRetencionAdmin(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, 'Motivo: Costo / Presupuesto');
  }

  if (opcionId === 'c_ret_aceptar_desc') {
    const srv = await obtenerServicioPorId(db, 'menu_nfc');
    const descMax = srv.descuentoMaxRetencion || 0;
    const dp = clienteData.datosPrimarios || {};

    await clienteRef.update({
      'servicios.menu_nfc.descuentoRetencionAplicado': descMax,
      'contrato.descuentoRetencionAplicado': descMax
    });

    await enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `🎉 *¡Beneficio activado!*\n\nHemos aplicado tu *${descMax}% de descuento preferencial* a tu cuenta. Gracias por seguir confiando en Trega.`
    );

    await notificarOEncolarAdmin(
      db, admin, phoneId, configNegocio, 'autogestion',
      `Retenido: ${dp.negocio || numeroCliente}`,
      `🛡️ *Cliente Retenido Automáticamente*\n• Negocio: *${dp.negocio || numeroCliente}* (${numeroCliente})\n• Beneficio aplicado: *${descMax}% OFF* en mantenimiento.`,
      numeroCliente, enviarMensajeWhatsApp
    );
    return;
  }

  if (opcionId === 'c_ret_uso') {
    return escalarRetencionAdmin(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, 'Motivo: Poco uso o fallas técnicas');
  }

  if (opcionId === 'c_ret_otro' || opcionId === 'c_ret_insistir') {
    return escalarRetencionAdmin(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, 'Insiste en solicitud de baja definitiva');
  }
}

// =========================================================
// FLUJOS GUIADOS DEL CLIENTE (ONBOARDING PRE-PAGO + AUTOGESTIÓN)
// =========================================================
export async function procesarPasoGuiadoCliente(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, texto) {
  const { paso, datos = {} } = clienteData.clientState;

  // --- ONBOARDING PRE-PAGO (RECOLECCIÓN COMPLETA ANTES DE COBRAR) ---
  if (paso === 'c_reg_negocio') {
    return avanzarPasoOnboarding(clienteRef, phoneId, numeroCliente, { ...datos, negocio: texto.trim() });
  }

  if (paso === 'c_reg_correo') {
    return avanzarPasoOnboarding(clienteRef, phoneId, numeroCliente, { ...datos, correo: texto.trim() });
  }

  if (paso === 'c_reg_direccion') {
    return avanzarPasoOnboarding(clienteRef, phoneId, numeroCliente, { ...datos, direccion: texto.trim() });
  }

  if (paso === 'c_reg_analitica') {
    const nuevosDatos = { ...datos, analitica: texto.trim() };
    await clienteRef.update({ clientState: { paso: 'c_reg_logo', datos: nuevosDatos } });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `📸 *Identidad de tu marca:* Envíame aquí la imagen de tu *logotipo* para preparar el diseño de tus acrílicos.\n_(Si no tienes logo a la mano, escribe *sin logo*)_.`
    );
  }

  if (paso === 'c_reg_logo') {
    const esImagenLogo = texto.startsWith('[Imagen]');
    const nuevosDatos = { ...datos, logoRecibido: esImagenLogo };
    await clienteRef.update({ clientState: { paso: 'c_reg_menu', datos: nuevosDatos } });
    return enviarMensajeWhatsApp(
      phoneId,
      numeroCliente,
      `🍽️ *Último paso antes de activar:* Envíame una *foto de tu menú actual* (o escríbelo/manda tu enlace) para dejar tu versión digital lista en cuanto confirmes.\n_(Si prefieres enviarlo después, escribe *pendiente*)_.`
    );
  }

  if (paso === 'c_reg_menu') {
    const slug = (datos.negocio || numeroCliente).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    const esImagenMenu = texto.startsWith('[Imagen]');
    const menuRecibido = esImagenMenu || texto.trim().toLowerCase() !== 'pendiente';
    const urlMenu = '[https://trega.app/m/](https://trega.app/m/)' + slug;

    const srv = await obtenerServicioPorId(db, 'menu_nfc');

    const servicioNfc = {
      negocio: datos.negocio,
      paqueteClave: datos.paqueteClave,
      paqueteNombre: datos.paqueteNombre,
      mesas: datos.mesas,
      precio: datos.precio,
      urlMenu,
      estado: 'pendiente_pago',
      datosSecundarios: {
        urlMenu,
        logoRecibido: Boolean(datos.logoRecibido),
        menuRecibido,
        notasMenu: esImagenMenu ? 'Imagen recibida en WhatsApp' : texto.trim()
      },
      creado_en: admin.firestore.FieldValue.serverTimestamp()
    };

    await clienteRef.update({
      esLead: true,
      'datosPrimarios.negocio': datos.negocio,
      'datosPrimarios.correo': datos.correo,
      'datosPrimarios.direccion': datos.direccion,
      'perfilAnalitico.domicilioYRedes': datos.analitica || '',
      'lead.negocio': datos.negocio,
      'lead.mesas': datos.mesas,
      'lead.interes': datos.paqueteNombre,
      'servicios.menu_nfc': servicioNfc,
      contrato: servicioNfc,
      clientState: null
    });

    const textoTarifa = formatearTarifaResumen(srv, datos.precio);

    return enviarBotonesWhatsApp(
      phoneId,
      numeroCliente,
      `📋 *Resumen y Condiciones de tu Servicio*\n\n` +
      `• Negocio: *${datos.negocio}*\n` +
      `• Plan: *${datos.paqueteNombre}*\n` +
      `• Inversión: ${textoTarifa}\n` +
      `• Entrega: ${datos.direccion}\n` +
      `• Expediente: ${datos.logoRecibido ? '✅ Logo' : '⚠️ Sin logo'} | ${menuRecibido ? '✅ Menú recibido' : '⏳ Pendiente'}\n\n` +
      `⏱️ *Tiempos:* ${srv.tiemposEntrega}\n` +
      `📜 *Condiciones:* ${srv.condiciones}\n\n` +
      `Todo está listo. Toca el botón para confirmar tu pago y arrancar producción:`,
      [
        { id: 'c_pagar_sim', title: '✅ Acepto y Pagar' },
        { id: 'c_cancelar_orden', title: '❌ Cancelar' }
      ]
    );
  }

  // --- AUTOGESTIÓN POST-VENTA ---
  if (paso === 'c_envio_act_menu') {
    await clienteRef.update({ clientState: null });
    const dp = clienteData.datosPrimarios || {};
    await enviarMensajeWhatsApp(phoneId, numeroCliente, '✅ *Solicitud recibida.* Estamos aplicando los cambios en tu menú digital y te avisaremos en cuanto quede reflejado.');

    await notificarOEncolarAdmin(
      db, admin, phoneId, configNegocio, 'autogestion',
      `Cambio Menú: ${dp.negocio || numeroCliente}`,
      `🍔 *Solicitud de Cambio en Menú*\n• Negocio: *${dp.negocio || numeroCliente}* (${numeroCliente})\n• Detalle: ${texto}`,
      numeroCliente, enviarMensajeWhatsApp
    );
    return;
  }

  if (paso === 'c_envio_act_redes') {
    await clienteRef.update({
      'servicios.menu_nfc.datosSecundarios.redesYHorarios': texto.trim(),
      clientState: null
    });
    const dp = clienteData.datosPrimarios || {};
    await enviarMensajeWhatsApp(phoneId, numeroCliente, '✅ *Datos actualizados.* Integraremos tus nuevas redes/horarios en tu menú digital.');

    await notificarOEncolarAdmin(
      db, admin, phoneId, configNegocio, 'autogestion',
      `Redes: ${dp.negocio || numeroCliente}`,
      `📱 *Actualización de Redes/Horarios*\n• Negocio: *${dp.negocio || numeroCliente}* (${numeroCliente})\n• Nuevos datos: ${texto}`,
      numeroCliente, enviarMensajeWhatsApp
    );
    return;
  }

  if (paso === 'c_envio_mas_acrilicos') {
    await clienteRef.update({ clientState: null });
    const dp = clienteData.datosPrimarios || {};
    await enviarMensajeWhatsApp(phoneId, numeroCliente, '✅ *Solicitud registrada.* En breve te confirmamos el total y tiempo de entrega de tus acrílicos adicionales.');

    await notificarOEncolarAdmin(
      db, admin, phoneId, configNegocio, 'venta',
      `Upsell: ${dp.negocio || numeroCliente}`,
      `➕ *Solicitud de Acrílicos Extra*\n• Negocio: *${dp.negocio || numeroCliente}* (${numeroCliente})\n• Cantidad solicitada: ${texto}`,
      numeroCliente, enviarMensajeWhatsApp
    );
    return;
  }

  await clienteRef.update({ clientState: null });
}

// =========================================================
// HELPERS INTERNOS
// =========================================================

async function avanzarPasoOnboarding(clienteRef, phoneId, numeroCliente, datos) {
  if (!datos.negocio) {
    await clienteRef.update({ clientState: { paso: 'c_reg_negocio', datos } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, `Excelente elección: *${datos.paqueteNombre}*.\n\n👉 ¿Cuál es el *nombre de tu negocio*?`);
  }

  if (!datos.correo) {
    await clienteRef.update({ clientState: { paso: 'c_reg_correo', datos } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, `Excelente, configuraremos *${datos.paqueteNombre}* para *${datos.negocio}*.\n\n👉 ¿Cuál es tu *correo electrónico* para comprobantes y accesos?`);
  }

  if (!datos.direccion) {
    await clienteRef.update({ clientState: { paso: 'c_reg_direccion', datos } });
    return enviarMensajeWhatsApp(phoneId, numeroCliente, `👉 Compárteme la *dirección exacta y colonia* donde entregaremos tus acrílicos:`);
  }

  // Dato justificado para Ciencia de Datos
  await clienteRef.update({ clientState: { paso: 'c_reg_analitica', datos } });
  return enviarMensajeWhatsApp(
    phoneId,
    numeroCliente,
    `👉 Para personalizar tu menú: ¿manejas *servicio a domicilio / apps* (como DiDi o Uber) y cuál es tu *red social principal*?`
  );
}

function formatearTarifaResumen(srv, precioInicial) {
  if (srv.tipoTarifa === 'inicial') return `*$${precioInicial.toLocaleString('es-MX')} MXN* (pago único)`;
  if (srv.tipoTarifa === 'mensual') return `*$${(srv.costoMensual || 0).toLocaleString('es-MX')} MXN/mes*`;
  return `*$${precioInicial.toLocaleString('es-MX')} MXN* inicial + *$${(srv.costoMensual || 0).toLocaleString('es-MX')} MXN/mes*`;
}

async function escalarRetencionAdmin(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData, motivo) {
  const dp = clienteData.datosPrimarios || {};
  await clienteRef.update({ botPausado: true, clientState: null });

  await enviarMensajeWhatsApp(
    phoneId,
    numeroCliente,
    'Entendemos tu solicitud. Un asesor de nuestro equipo revisará tu cuenta personalmente para darte la mejor solución. Enseguida te escribimos por aquí.'
  );

  await notificarOEncolarAdmin(
    db, admin, phoneId, configNegocio, 'retencion',
    `Retención: ${dp.negocio || numeroCliente}`,
    `🛡️ *ALERTA DE RETENCIÓN / BAJA*\n• Negocio: *${dp.negocio || numeroCliente}* (${numeroCliente})\n• ${motivo}\n\n_Entra a tu Bandeja de Pendientes y toca "Atender ahora" para responderle en Modo Enfoque._`,
    numeroCliente, enviarMensajeWhatsApp
  );
}

// =========================================================
// MOTOR ZERO-TOUCH: ACTIVACIÓN Y ORDEN DE PRODUCCIÓN
// =========================================================
async function ejecutarActivacionAutomatica(db, admin, phoneId, configNegocio, clienteRef, numeroCliente, clienteData) {
  const contrato = clienteData.servicios?.menu_nfc || clienteData.contrato;
  const dp = clienteData.datosPrimarios || {};
  if (!contrato) return;

  const srv = await obtenerServicioPorId(db, 'menu_nfc');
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

  pendientesAdmin.push(`Entregar en: *${direccionEntrega}*.`);

  await clienteRef.update({
    'contrato.estado': 'activo',
    'contrato.fecha_pago': admin.firestore.FieldValue.serverTimestamp(),
    'servicios.menu_nfc.estado': 'activo',
    'servicios.menu_nfc.fecha_pago': admin.firestore.FieldValue.serverTimestamp(),
    clientState: null
  });

  // POST-PAGO = SOLO RESULTADOS (Cero petición de archivos)
  await enviarMensajeWhatsApp(
    phoneId,
    numeroCliente,
    `🎉 *¡Pago confirmado! Tu proyecto ya está en producción.*\n\n` +
    `Ya tenemos toda la información de *${nombreNegocio}* (${contrato.paqueteNombre}).\n` +
    `⏱️ *Próximo aviso:* ${srv.tiemposEntrega}\n\n` +
    `Nosotros nos encargamos de todo y te avisaremos en cuanto tu menú esté publicado y tus acrílicos salgan a entrega.\n\n` +
    `_Escribe *mi cuenta* en cualquier momento para actualizar precios, redes o pedir más acrílicos._`
  );

  const listaPendientes = pendientesAdmin.map((p, i) => `${i + 1}. ${p}`).join('\n');
  const detalleAdmin = `💰 *¡NUEVA VENTA ZERO-TOUCH!*\n\n` +
    `🏪 *Cliente:* ${nombreNegocio} (${numeroCliente})\n` +
    `📧 *Correo:* ${dp.correo || '-'}\n` +
    `📍 *Entrega:* ${direccionEntrega}\n` +
    `📦 *Plan:* ${contrato.paqueteNombre} — *$${contrato.precio.toLocaleString('es-MX')} MXN*\n\n` +
    `✅ *Hecho automáticamente:*\n` +
    `• Pago confirmado, expediente completo y contrato activado.\n` +
    `${reporteHardwareAdmin}\n\n` +
    `📌 *Pendiente para ti:*\n${listaPendientes}`;

  await notificarOEncolarAdmin(
    db, admin, phoneId, configNegocio, 'venta',
    `Venta: ${nombreNegocio}`,
    detalleAdmin,
    numeroCliente, enviarMensajeWhatsApp
  );
}
