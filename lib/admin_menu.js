import {
  limpiarTel,
  enviarMensajeWhatsApp,
  enviarListaWhatsApp,
  enviarBotonesWhatsApp
} from './whatsapp.js';
import {
  obtenerServicios,
  obtenerServicioPorId
} from './services.js';

// =========================================================
// NIVEL 0: MENÚ PRINCIPAL
// =========================================================
export async function enviarMenuPrincipal(phoneId, configNegocio, db = null) {
  const estadoBot = configNegocio.botActivo ? '🟢 Activo' : '🔴 Pausado';
  let pendientesCola = 0;

  if (db) {
    const colaSnap = await db.collection('cola_admin').where('estado', '==', 'pendiente').get();
    pendientesCola = colaSnap.docs.filter(d => d.data().phoneId === phoneId).length;
  }

  const tituloCola = pendientesCola > 0 ? `🔔 Pendientes (${pendientesCola})` : '🔔 Bandeja (0)';

  const secciones = [
    {
      title: 'Atención Prioritaria',
      rows: [
        { id: 'cat_cola', title: tituloCola, description: 'Resolver escalaciones, ventas y retenciones uno a uno' }
      ]
    },
    {
      title: 'Operación Trega',
      rows: [
        { id: 'cat_clientes', title: '👥 Clientes y Cuentas', description: 'Fichas 360°, leads, mensajes y servicios' },
        { id: 'cat_servicios', title: '🛍️ Servicios y Tarifas', description: 'Precios, paquetes, condiciones y descuentos' },
        { id: 'cat_hardware', title: '📦 Hardware y Activos', description: 'Inventario NFC/QR, lotes, fallas y bajas' },
        { id: 'cat_ia', title: '🤖 Automatización e IA', description: 'Estado del bot, prompt y conocimiento extra' },
        { id: 'cat_finanzas', title: '💳 Finanzas y Métricas', description: 'Resumen de ingresos estimados y actividad' }
      ]
    }
  ];

  await enviarListaWhatsApp(
    phoneId,
    configNegocio.adminPhone,
    'Panel de Control Trega',
    `Estado global del bot: *${estadoBot}*\nPendientes en bandeja: *${pendientesCola}*\n\nSelecciona una categoría:`,
    'Escribe "menu" en cualquier momento',
    'Abrir Categorías',
    secciones
  );
}

// =========================================================
// ENRUTADOR DE OPCIONES INTERACTIVAS (BOTONES Y LISTAS)
// =========================================================
export async function procesarOpcionMenuAdmin(db, admin, phoneId, configNegocio, opcionId) {
  const negocioRef = db.collection('negocios').doc(phoneId);
  const adminPhone = configNegocio.adminPhone;

  if (opcionId === 'nav_home') {
    await negocioRef.update({ adminState: null, adminFocus: null });
    return enviarMenuPrincipal(phoneId, configNegocio, db);
  }

  // =========================================================
  // BANDEJA DE PENDIENTES Y MODO ENFOQUE
  // =========================================================
  if (opcionId === 'cat_cola') {
    await negocioRef.update({ adminState: null, adminFocus: null });
    return mostrarBandejaPendientes(db, phoneId, adminPhone);
  }

  if (opcionId.startsWith('cola_ver_')) {
    const colaId = opcionId.replace('cola_ver_', '');
    return mostrarDetalleCola(db, phoneId, adminPhone, colaId);
  }

  if (opcionId.startsWith('cola_atender_')) {
    const colaId = opcionId.replace('cola_atender_', '');
    const doc = await db.collection('cola_admin').doc(colaId).get();
    if (!doc.exists) return enviarRetorno(phoneId, adminPhone, '⚠️ Este asunto ya no existe.', 'cat_cola', '⬅️ Bandeja');

    const d = doc.data();
    await negocioRef.update({
      adminState: null,
      adminFocus: {
        colaId,
        clienteTelefono: d.clienteTelefono,
        tipo: d.tipo,
        titulo: d.titulo,
        resumen: d.detalle
      }
    });

    return enviarMensajeWhatsApp(
      phoneId,
      adminPhone,
      `🎯 *MODO ENFOQUE ACTIVO*\n\n` +
      `Atendiendo a: *${d.titulo}*\n` +
      `_(Mientras estés aquí, no te interrumpirán otras notificaciones)_\n\n` +
      `👉 *Envía ahora tu respuesta* (texto o nota de voz) para que la IA se la redacte y envíe al cliente.\n` +
      `_Escribe *cancelar* para salir sin responder._`
    );
  }

  if (opcionId.startsWith('cola_visto_')) {
    const colaId = opcionId.replace('cola_visto_', '');
    await db.collection('cola_admin').doc(colaId).update({
      estado: 'resuelta',
      resuelta_en: admin.firestore.FieldValue.serverTimestamp()
    });
    return enviarRetorno(phoneId, adminPhone, '✅ Asunto marcado como atendido/visto.', 'cat_cola', '⬅️ Bandeja');
  }

  // =========================================================
  // CATEGORÍA: SERVICIOS Y TARIFAS (FUENTE ÚNICA DE VERDAD)
  // =========================================================
  if (opcionId === 'cat_servicios') {
    await negocioRef.update({ adminState: null });
    return mostrarMenuServicios(db, phoneId, adminPhone);
  }

  if (opcionId.startsWith('srv_ver_')) {
    const srvId = opcionId.replace('srv_ver_', '');
    await negocioRef.update({ adminState: null });
    return mostrarDetalleServicio(db, phoneId, adminPhone, srvId);
  }

  if (opcionId.startsWith('srv_tarifa_')) {
    const srvId = opcionId.replace('srv_tarifa_', '');
    return enviarBotonesWhatsApp(
      phoneId,
      adminPhone,
      `Selecciona el *esquema de cobro* para este servicio:`,
      [
        { id: `srv_settarifa_${srvId}_inicial`, title: 'Solo Pago Inicial' },
        { id: `srv_settarifa_${srvId}_mensual`, title: 'Solo Mensualidad' },
        { id: `srv_settarifa_${srvId}_ambos`, title: 'Inicial + Mensual' }
      ]
    );
  }

  if (opcionId.startsWith('srv_settarifa_')) {
    const resto = opcionId.replace('srv_settarifa_', '');
    const ultimoGuion = resto.lastIndexOf('_');
    const srvId = resto.slice(0, ultimoGuion);
    const tipoTarifa = resto.slice(ultimoGuion + 1);

    await db.collection('servicios_catalogo').doc(srvId).update({ tipoTarifa });
    return enviarRetorno(phoneId, adminPhone, `✅ Esquema de cobro actualizado a: *${tipoTarifa}*.`, `srv_ver_${srvId}`, '⬅️ Ver Servicio');
  }

  if (opcionId.startsWith('srv_mensual_')) {
    const srvId = opcionId.replace('srv_mensual_', '');
    await negocioRef.update({ adminState: { paso: 'srv_edit_mensual', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '💵 Envía el nuevo *costo mensual* en MXN (solo número, ej. `299`):');
  }

  if (opcionId.startsWith('srv_desc_')) {
    const srvId = opcionId.replace('srv_desc_', '');
    await negocioRef.update({ adminState: { paso: 'srv_edit_desc', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🛡️ Envía el *porcentaje máximo de descuento* para retención (ej. `20` para 20%, `0` para desactivar):');
  }

  if (opcionId.startsWith('srv_tiempos_')) {
    const srvId = opcionId.replace('srv_tiempos_', '');
    await negocioRef.update({ adminState: { paso: 'srv_edit_tiempos', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '⏱️ Envía el nuevo texto de *tiempos de entrega*:');
  }

  if (opcionId.startsWith('srv_cond_')) {
    const srvId = opcionId.replace('srv_cond_', '');
    await negocioRef.update({ adminState: { paso: 'srv_edit_cond', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '📜 Envía las nuevas *condiciones del servicio*:');
  }

  if (opcionId.startsWith('srv_paq_')) {
    const srvId = opcionId.replace('srv_paq_', '');
    return mostrarPaquetesServicio(db, phoneId, adminPhone, srvId);
  }

  if (opcionId.startsWith('srv_editpaq_')) {
    const resto = opcionId.replace('srv_editpaq_', '');
    const ultimoGuion = resto.lastIndexOf('_');
    const srvId = resto.slice(0, ultimoGuion);
    const paqKey = resto.slice(ultimoGuion + 1);

    await negocioRef.update({ adminState: { paso: 'srv_edit_paq_precio', datos: { srvId, paqKey } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `💰 Envía el nuevo *precio inicial* en MXN para el paquete *${paqKey}* (solo número, ej. \`1999\`):`);
  }

  if (opcionId.startsWith('srv_toggle_')) {
    const srvId = opcionId.replace('srv_toggle_', '');
    const srv = await obtenerServicioPorId(db, srvId);
    const nuevoActivo = srv.activo === false;
    await db.collection('servicios_catalogo').doc(srvId).update({ activo: nuevoActivo });
    return enviarRetorno(phoneId, adminPhone, nuevoActivo ? '🟢 Servicio *activado* en catálogo.' : '🔴 Servicio *desactivado* del catálogo.', `srv_ver_${srvId}`, '⬅️ Ver Servicio');
  }

  // =========================================================
  // CATEGORÍA: CLIENTES Y CUENTAS
  // =========================================================
  if (opcionId === 'cat_clientes') {
    await negocioRef.update({ adminState: null });
    return mostrarListaClientes(db, phoneId, adminPhone);
  }

  if (opcionId === 'cli_buscar') {
    await negocioRef.update({ adminState: { paso: 'cli_buscar_tel', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🔍 *Buscar Cliente*\n\nEnvía el número de teléfono (10 dígitos) o escribe *cancelar*:');
  }

  if (opcionId.startsWith('cli_ver_')) {
    const tel = opcionId.replace('cli_ver_', '');
    await negocioRef.update({ adminState: null });
    return mostrarFichaCliente(db, phoneId, adminPhone, tel);
  }

  if (opcionId.startsWith('cli_msg_')) {
    const tel = opcionId.replace('cli_msg_', '');
    await negocioRef.update({ adminState: { paso: 'cli_enviar_msg', datos: { tel } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `💬 Escribe el mensaje que quieres enviarle a *${tel}* (o escribe *cancelar*):`);
  }

  if (opcionId.startsWith('cli_bot_')) {
    const tel = opcionId.replace('cli_bot_', '');
    const clienteRef = db.collection('clientes').doc(tel);
    const doc = await clienteRef.get();
    if (!doc.exists) return enviarRetorno(phoneId, adminPhone, '⚠️ Cliente no encontrado.', 'cat_clientes', '⬅️ Clientes');

    const nuevoPausado = !doc.data().botPausado;
    await clienteRef.update({ botPausado: nuevoPausado });

    if (!nuevoPausado) {
      const escSnap = await db.collection('escalaciones').where('estado', '==', 'pendiente').get();
      const cierres = escSnap.docs
        .filter(d => d.data().phoneId === phoneId && d.data().clienteTelefono === tel)
        .map(d => d.ref.update({
          estado: 'resuelta',
          instruccionAdmin: 'Reactivado desde Ficha 360°',
          fecha_resolucion: admin.firestore.FieldValue.serverTimestamp()
        }));
      await Promise.all(cierres);
    }

    const texto = nuevoPausado ? `⏸️ Bot IA *pausado* para ${tel}.` : `▶️ Bot IA *reactivado* para ${tel}.`;
    return enviarRetorno(phoneId, adminPhone, texto, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  if (opcionId.startsWith('cli_nfc_asig_')) {
    const tel = opcionId.replace('cli_nfc_asig_', '');
    await negocioRef.update({ adminState: { paso: 'cli_nfc_cant', datos: { tel } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `🏷️ *Asignar NFC a ${tel}*\n\n👉 *Paso 1/2:* ¿Cuántos tags NFC le vamos a asignar?`);
  }

  if (opcionId.startsWith('cli_nfc_pausar_') || opcionId.startsWith('cli_nfc_activar_')) {
    const esPausar = opcionId.startsWith('cli_nfc_pausar_');
    const tel = opcionId.replace(esPausar ? 'cli_nfc_pausar_' : 'cli_nfc_activar_', '');
    const nuevoEstado = esPausar ? 'suspendido' : 'asignado';

    const snap = await db.collection('inventario_nfc').where('clienteTelefono', '==', tel).get();
    if (snap.empty) {
      return enviarRetorno(phoneId, adminPhone, `⚠️ El cliente *${tel}* no tiene tags NFC asignados.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
    }

    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, { estado: nuevoEstado }));
    await batch.commit();

    const icono = esPausar ? '🔴 Suspendidos' : '🟢 Reactivados';
    return enviarRetorno(phoneId, adminPhone, `${icono} *${snap.size} tags NFC* de *${tel}*.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  if (opcionId.startsWith('cli_nfc_liberar_')) {
    const tel = opcionId.replace('cli_nfc_liberar_', '');
    const snap = await db.collection('inventario_nfc').where('clienteTelefono', '==', tel).get();

    if (snap.empty) {
      return enviarRetorno(phoneId, adminPhone, `⚠️ El cliente *${tel}* no tiene tags NFC asignados.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
    }

    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, {
      estado: 'disponible',
      clienteTelefono: null,
      negocioNombre: null,
      urlDestino: null
    }));
    await batch.commit();

    return enviarRetorno(phoneId, adminPhone, `🔓 *${snap.size} tags NFC liberados* de ${tel} y regresados a stock disponible.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  // =========================================================
  // CATEGORÍA: HARDWARE Y ACTIVOS
  // =========================================================
  if (opcionId === 'cat_hardware') {
    await negocioRef.update({ adminState: null });
    return mostrarMenuHardware(db, phoneId, adminPhone);
  }

  if (opcionId === 'hw_nfc_crear') {
    await negocioRef.update({ adminState: { paso: 'hw_nfc_crear_cant', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🏷️ *Crear lote NFC*\n\n¿Cuántos tags nuevos deseas generar en inventario? (1 al 50):');
  }

  if (opcionId === 'hw_nfc_gestionar') {
    await negocioRef.update({ adminState: { paso: 'hw_nfc_gestionar_id', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🔧 *Gestionar Tag por ID*\n\nEnvía el ID del tag (ejemplo: `0001`) para ver su QR, liberarlo, marcarlo dañado o eliminarlo:');
  }

  if (opcionId.startsWith('tag_liberar_')) {
    const tagId = opcionId.replace('tag_liberar_', '');
    await db.collection('inventario_nfc').doc(tagId).update({
      estado: 'disponible',
      clienteTelefono: null,
      negocioNombre: null,
      urlDestino: null
    });
    return enviarRetorno(phoneId, adminPhone, `🟢 Tag *#${tagId}* liberado y disponible en stock.`, 'cat_hardware', '⬅️ Hardware');
  }

  if (opcionId.startsWith('tag_danado_')) {
    const tagId = opcionId.replace('tag_danado_', '');
    await db.collection('inventario_nfc').doc(tagId).update({
      estado: 'danado',
      clienteTelefono: null,
      negocioNombre: null,
      urlDestino: null
    });
    return enviarRetorno(phoneId, adminPhone, `⚠️ Tag *#${tagId}* marcado como *fuera de servicio (dañado)*.`, 'cat_hardware', '⬅️ Hardware');
  }

  if (opcionId.startsWith('tag_eliminar_')) {
    const tagId = opcionId.replace('tag_eliminar_', '');
    await db.collection('inventario_nfc').doc(tagId).delete();
    return enviarRetorno(phoneId, adminPhone, `🗑️ Tag *#${tagId}* eliminado permanentemente del inventario.`, 'cat_hardware', '⬅️ Hardware');
  }

  // =========================================================
  // CATEGORÍA: AUTOMATIZACIÓN E IA
  // =========================================================
  if (opcionId === 'cat_ia') {
    await negocioRef.update({ adminState: null });
    return mostrarMenuIA(db, phoneId, configNegocio);
  }

  if (opcionId === 'ia_toggle') {
    const nuevoEstado = !configNegocio.botActivo;
    await negocioRef.update({ botActivo: nuevoEstado });
    const msg = nuevoEstado ? '▶️ *Bot global activado.*' : '⏸️ *Bot global pausado.*';
    return enviarRetorno(phoneId, adminPhone, msg, 'cat_ia', '⬅️ Volver a IA');
  }

  if (opcionId === 'ia_prompt') {
    await negocioRef.update({ adminState: { paso: 'ia_editar_prompt', datos: {} } });
    return enviarMensajeWhatsApp(
      phoneId,
      adminPhone,
      `📝 *Prompt actual:*\n${configNegocio.systemPrompt || '(Vacío)'}\n\n👉 Envía el nuevo texto (o escribe *cancelar*):`
    );
  }

  if (opcionId === 'ia_catalogo') {
    await negocioRef.update({ adminState: { paso: 'ia_editar_catalogo', datos: {} } });
    return enviarMensajeWhatsApp(
      phoneId,
      adminPhone,
      `📦 *Conocimiento extra / FAQs*\n\n👉 Envía el texto de preguntas frecuentes o notas adicionales (los precios se editan en *Servicios y Tarifas*):`
    );
  }

  // =========================================================
  // CATEGORÍA: FINANZAS Y MÉTRICAS
  // =========================================================
  if (opcionId === 'cat_finanzas') {
    await negocioRef.update({ adminState: null });
    return mostrarFinanzas(db, phoneId, adminPhone);
  }

  return enviarMenuPrincipal(phoneId, configNegocio, db);
}

// =========================================================
// FLUJOS GUIADOS (RESPUESTAS DE TEXTO DEL ADMIN)
// =========================================================
export async function procesarPasoGuiadoAdmin(db, admin, phoneId, configNegocio, texto) {
  const negocioRef = db.collection('negocios').doc(phoneId);
  const adminPhone = configNegocio.adminPhone;
  const { paso, datos = {} } = configNegocio.adminState;

  // --- EDICIÓN DE SERVICIOS Y TARIFAS ---
  if (paso === 'srv_edit_mensual') {
    const monto = parseFloat(texto.replace(/[^0-9.]/g, ''));
    if (isNaN(monto) || monto < 0) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un número válido (ej. `299`).');
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ costoMensual: monto });
    return enviarRetorno(phoneId, adminPhone, `✅ Costo mensual actualizado a *$${monto} MXN/mes*.`, `srv_ver_${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_desc') {
    const pct = parseInt(texto.replace(/\D/g, ''), 10);
    if (isNaN(pct) || pct < 0 || pct > 100) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un porcentaje entre 0 y 100.');
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ descuentoMaxRetencion: pct });
    return enviarRetorno(phoneId, adminPhone, `✅ Descuento máximo de retención actualizado a *${pct}%*.`, `srv_ver_${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_tiempos') {
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ tiemposEntrega: texto.trim() });
    return enviarRetorno(phoneId, adminPhone, '✅ Tiempos de entrega actualizados.', `srv_ver_${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_cond') {
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ condiciones: texto.trim() });
    return enviarRetorno(phoneId, adminPhone, '✅ Condiciones del servicio actualizadas.', `srv_ver_${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_paq_precio') {
    const monto = parseFloat(texto.replace(/[^0-9.]/g, ''));
    if (isNaN(monto) || monto < 0) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un número válido (ej. `1999`).');
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({
      [`paquetes.${datos.paqKey}.precioInicial`]: monto
    });
    return enviarRetorno(phoneId, adminPhone, `✅ Precio del paquete *${datos.paqKey}* actualizado a *$${monto} MXN*.`, `srv_ver_${datos.srvId}`, '⬅️ Ver Servicio');
  }

  // --- CLIENTES Y HARDWARE ---
  if (paso === 'cli_buscar_tel') {
    const tel = limpiarTel(texto);
    if (tel.length < 10) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Número inválido. Envía 10 dígitos (o escribe *cancelar*).');
    await negocioRef.update({ adminState: null });
    return mostrarFichaCliente(db, phoneId, adminPhone, tel);
  }

  if (paso === 'cli_enviar_msg') {
    const tel = datos.tel;
    await negocioRef.update({ adminState: null });

    const enviadoId = await enviarMensajeWhatsApp(phoneId, tel, texto);
    if (!enviadoId) {
      return enviarRetorno(phoneId, adminPhone, `❌ No se pudo enviar a *${tel}* (posible ventana de 24h cerrada).`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
    }

    const clienteRef = db.collection('clientes').doc(tel);
    await clienteRef.collection('mensajes').add({
      role: 'model',
      text: texto,
      timestamp: admin.firestore.FieldValue.serverTimestamp()
    });

    return enviarRetorno(phoneId, adminPhone, `📤 *Enviado a ${tel}:*\n"${texto}"`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  if (paso === 'cli_nfc_cant') {
    const cantidad = parseInt(texto, 10);
    if (isNaN(cantidad) || cantidad < 1) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un número válido (ej. 5).');
    await negocioRef.update({ adminState: { paso: 'cli_nfc_url', datos: { ...datos, cantidad } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `👉 *Paso 2/2:* Envía la URL de destino del menú (ej. https://trega.app/m/mariscos):`);
  }

  if (paso === 'cli_nfc_url') {
    await negocioRef.update({ adminState: null });
    let urlDestino = texto.trim();
    if (!urlDestino.startsWith('http://') && !urlDestino.startsWith('https://')) urlDestino = 'https://' + urlDestino;

    const dispSnap = await db.collection('inventario_nfc').where('estado', '==', 'disponible').get();
    const disponibles = dispSnap.docs.sort((a, b) => a.id.localeCompare(b.id));

    if (disponibles.length < datos.cantidad) {
      return enviarRetorno(
        phoneId,
        adminPhone,
        `⚠️ Solo hay *${disponibles.length}* tags disponibles y pediste *${datos.cantidad}*.`,
        'cat_hardware',
        '📦 Ir a Hardware'
      );
    }

    const clienteDoc = await db.collection('clientes').doc(datos.tel).get();
    const cData = clienteDoc.exists ? clienteDoc.data() : {};
    const negocioNombre = cData.datosPrimarios?.negocio || cData.lead?.negocio || cData.nombre || datos.tel;

    const seleccionados = disponibles.slice(0, datos.cantidad);
    const batch = db.batch();
    const links = [];

    seleccionados.forEach(doc => {
      batch.update(doc.ref, {
        estado: 'asignado',
        clienteTelefono: datos.tel,
        negocioNombre,
        urlDestino,
        asignado_en: admin.firestore.FieldValue.serverTimestamp()
      });
      links.push(`• *#${doc.id}* → https://trega.app/t/${doc.id}`);
    });
    await batch.commit();

    const primerId = seleccionados[0].id;
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(`https://trega.app/t/${primerId}`)}`;

    const resumen = `✅ *${datos.cantidad} tags asignados a ${negocioNombre}*\n\n` +
      `🔗 *Destino:* ${urlDestino}\n\n${links.slice(0, 8).join('\n')}` +
      (links.length > 8 ? `\n_...y ${links.length - 8} más._` : '') +
      `\n\n🖼️ *QR #${primerId}:*\n${qrUrl}`;

    return enviarRetorno(phoneId, adminPhone, resumen, `cli_ver_${datos.tel}`, '⬅️ Ver Cliente');
  }

  if (paso === 'hw_nfc_crear_cant') {
    const cantidad = parseInt(texto, 10);
    if (isNaN(cantidad) || cantidad < 1 || cantidad > 50) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un número entre 1 y 50.');
    await negocioRef.update({ adminState: null });

    const snap = await db.collection('inventario_nfc').get();
    let maxNum = 0;
    snap.docs.forEach(d => {
      const n = parseInt(d.id, 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    });

    const batch = db.batch();
    const creados = [];
    for (let i = 1; i <= cantidad; i++) {
      const tagId = String(maxNum + i).padStart(4, '0');
      batch.set(db.collection('inventario_nfc').doc(tagId), {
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

    return enviarRetorno(
      phoneId,
      adminPhone,
      `🏷️ *${cantidad} tags NFC creados*\n• Rango: *#${creados[0]}* al *#${creados[creados.length - 1]}*\n• Link: https://trega.app/t/${creados[0]}`,
      'cat_hardware',
      '⬅️ Hardware'
    );
  }

  if (paso === 'hw_nfc_gestionar_id') {
    await negocioRef.update({ adminState: null });
    const tagId = String(texto || '').replace(/\D/g, '').padStart(4, '0');
    const doc = await db.collection('inventario_nfc').doc(tagId).get();

    if (!doc.exists) {
      return enviarRetorno(phoneId, adminPhone, `⚠️ El tag *#${tagId}* no existe.`, 'cat_hardware', '⬅️ Hardware');
    }

    const d = doc.data();
    const urlPermanente = `https://trega.app/t/${tagId}`;
    const urlQR = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(urlPermanente)}`;

    const cuerpo = `🏷️ *Tag #${tagId}*\n` +
      `• Estado: *${d.estado}*\n` +
      `• Negocio: ${d.negocioNombre || 'Sin asignar'}\n` +
      `• Destino: ${d.urlDestino || '-'}\n` +
      `• Escaneos: ${d.escaneos || 0}\n` +
      `• Link: ${urlPermanente}\n` +
      `• QR: ${urlQR}`;

    await enviarBotonesWhatsApp(phoneId, adminPhone, cuerpo, [
      { id: `tag_liberar_${tagId}`, title: '🟢 Liberar a stock' },
      { id: `tag_danado_${tagId}`, title: '⚠️ Marcar Dañado' },
      { id: `tag_eliminar_${tagId}`, title: '🗑️ Eliminar stock' }
    ]);
    return;
  }

  if (paso === 'ia_editar_prompt') {
    await negocioRef.update({ systemPrompt: texto, adminState: null });
    return enviarRetorno(phoneId, adminPhone, '✅ *Prompt actualizado en Firestore.*', 'cat_ia', '⬅️ Volver a IA');
  }

  if (paso === 'ia_editar_catalogo') {
    await negocioRef.update({ baseConocimiento: texto, adminState: null });
    return enviarRetorno(phoneId, adminPhone, '✅ *Conocimiento extra actualizado en Firestore.*', 'cat_ia', '⬅️ Volver a IA');
  }

  await negocioRef.update({ adminState: null });
  return enviarMenuPrincipal(phoneId, configNegocio, db);
}

// =========================================================
// VISTAS INTERNAS
// =========================================================

async function mostrarBandejaPendientes(db, phoneId, adminPhone) {
  const snap = await db.collection('cola_admin').where('estado', '==', 'pendiente').get();
  const items = snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(d => d.phoneId === phoneId)
    .sort((a, b) => (b.creado_en?.toMillis() || 0) - (a.creado_en?.toMillis() || 0))
    .slice(0, 8);

  if (items.length === 0) {
    return enviarRetorno(phoneId, adminPhone, '✅ *Bandeja limpia.* No tienes asuntos pendientes por atender.', 'nav_home', '🏠 Menú Principal');
  }

  const iconos = { escalacion: '🚨', retencion: '🛡️', venta: '💰', autogestion: '🔔' };
  const filas = items.map(item => ({
    id: `cola_ver_${item.id}`,
    title: `${iconos[item.tipo] || '📌'} ${(item.titulo || item.tipo).slice(0, 20)}`,
    description: (item.detalle || '').replace(/\n/g, ' ').slice(0, 70)
  }));

  const secciones = [
    { title: `Pendientes (${items.length})`, rows: filas },
    { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }] }
  ];

  await enviarListaWhatsApp(
    phoneId,
    adminPhone,
    '🔔 Bandeja de Pendientes',
    `Tienes *${items.length}* asunto(s) en cola.\nSelecciona cuál quieres revisar o atender primero:`,
    'Modo Enfoque Trega',
    'Elegir Asunto',
    secciones
  );
}

async function mostrarDetalleCola(db, phoneId, adminPhone, colaId) {
  const doc = await db.collection('cola_admin').doc(colaId).get();
  if (!doc.exists) return enviarRetorno(phoneId, adminPhone, '⚠️ Asunto no encontrado.', 'cat_cola', '⬅️ Bandeja');

  const d = doc.data();
  const requiereRespuesta = d.tipo === 'escalacion' || d.tipo === 'retencion';

  if (requiereRespuesta) {
    await enviarBotonesWhatsApp(phoneId, adminPhone, d.detalle, [
      { id: `cola_atender_${colaId}`, title: '🎯 Atender ahora' },
      { id: `cola_visto_${colaId}`, title: '✅ Marcar resuelto' },
      { id: 'cat_cola', title: '⬅️ Bandeja' }
    ]);
  } else {
    const botones = [{ id: `cola_visto_${colaId}`, title: '✅ Marcar visto' }];
    if (d.clienteTelefono) botones.push({ id: `cli_ver_${d.clienteTelefono}`, title: '👤 Ver Cliente' });
    botones.push({ id: 'cat_cola', title: '⬅️ Bandeja' });
    await enviarBotonesWhatsApp(phoneId, adminPhone, d.detalle, botones);
  }
}

async function mostrarMenuServicios(db, phoneId, adminPhone) {
  const servicios = await obtenerServicios(db, false);

  const filas = servicios.slice(0, 8).map(s => ({
    id: `srv_ver_${s.id}`,
    title: `${s.activo === false ? '🔴' : '🟢'} ${s.nombre.slice(0, 20)}`,
    description: `Tarifa: ${s.tipoTarifa} | Desc. máx: ${s.descuentoMaxRetencion || 0}%`.slice(0, 72)
  }));

  const secciones = [
    { title: 'Servicios Configurados', rows: filas },
    { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }] }
  ];

  await enviarListaWhatsApp(
    phoneId,
    adminPhone,
    '🛍️ Servicios y Tarifas',
    'Toda modificación aquí actualiza automáticamente lo que cotiza la IA y cobra el Portal:',
    'Fuente única de verdad',
    'Elegir Servicio',
    secciones
  );
}

async function mostrarDetalleServicio(db, phoneId, adminPhone, srvId) {
  const s = await obtenerServicioPorId(db, srvId);
  const paqs = Object.entries(s.paquetes || {})
    .map(([, p]) => `• ${p.nombre}: *$${p.precioInicial}*`)
    .join('\n');

  const cuerpo = `🛍️ *${s.nombre}* (${s.activo === false ? '🔴 Inactivo' : '🟢 Activo'})\n\n` +
    `• *Esquema:* ${s.tipoTarifa}\n` +
    `• *Mensualidad:* $${s.costoMensual || 0} MXN\n` +
    `• *Desc. máx retención:* ${s.descuentoMaxRetencion || 0}%\n` +
    `• *Paquetes:*\n${paqs}\n\n` +
    `⏱️ *Tiempos:* ${s.tiemposEntrega}\n` +
    `📜 *Condiciones:* ${s.condiciones}`;

  const secciones = [
    {
      title: 'Editar Parámetros',
      rows: [
        { id: `srv_paq_${srvId}`, title: '💰 Precios de Paquetes', description: 'Editar costo inicial de cada paquete' },
        { id: `srv_tarifa_${srvId}`, title: '🔄 Esquema de Cobro', description: 'Solo inicial, solo mensual o ambos' },
        { id: `srv_mensual_${srvId}`, title: '💵 Costo Mensual', description: `Actual: $${s.costoMensual || 0} MXN` },
        { id: `srv_desc_${srvId}`, title: '🛡️ Desc. Máx Retención', description: `Actual: ${s.descuentoMaxRetencion || 0}%` },
        { id: `srv_tiempos_${srvId}`, title: '⏱️ Tiempos de Entrega', description: 'Editar promesa de entrega' },
        { id: `srv_cond_${srvId}`, title: '📜 Condiciones', description: 'Editar términos y alcances' },
        { id: `srv_toggle_${srvId}`, title: s.activo === false ? '🟢 Activar Servicio' : '🔴 Desactivar Servicio', description: 'Mostrar u ocultar en catálogo' }
      ]
    },
    {
      title: 'Navegación',
      rows: [
        { id: 'cat_servicios', title: '⬅️ Servicios', description: 'Volver a la lista de servicios' },
        { id: 'nav_home', title: '🏠 Menú Principal', description: 'Ir al inicio' }
      ]
    }
  ];

  await enviarListaWhatsApp(phoneId, adminPhone, 'Configurar Servicio', cuerpo, 'Trega Catálogo', 'Editar Servicio', secciones);
}

async function mostrarPaquetesServicio(db, phoneId, adminPhone, srvId) {
  const s = await obtenerServicioPorId(db, srvId);
  const filas = Object.entries(s.paquetes || {}).map(([key, p]) => ({
    id: `srv_editpaq_${srvId}_${key}`,
    title: p.nombre.slice(0, 24),
    description: `Precio inicial actual: $${p.precioInicial} MXN (${p.mesas} uds)`
  }));

  const secciones = [
    { title: 'Elige paquete a editar', rows: filas },
    { title: 'Navegación', rows: [{ id: `srv_ver_${srvId}`, title: '⬅️ Volver al Servicio', description: 'Regresar' }] }
  ];

  await enviarListaWhatsApp(phoneId, adminPhone, '💰 Precios de Paquetes', `Selecciona el paquete de *${s.nombre}* que deseas ajustar:`, 'Trega Tarifas', 'Elegir Paquete', secciones);
}

async function mostrarListaClientes(db, phoneId, adminPhone) {
  const snap = await db.collection('clientes').get();
  const clientes = snap.docs
    .map(doc => ({ tel: doc.id, ...doc.data() }))
    .sort((a, b) => (b.ultimo_contacto?.toMillis() || 0) - (a.ultimo_contacto?.toMillis() || 0))
    .slice(0, 8);

  const filasClientes = clientes.map(c => {
    const titulo = (c.datosPrimarios?.negocio || c.lead?.negocio || c.nombre || c.tel).slice(0, 24);
    const desc = `${c.tel}${c.datosPrimarios?.ciudad ? ' • ' + c.datosPrimarios.ciudad : ''}${c.botPausado ? ' • ⏸️ Pausado' : ''}`.slice(0, 72);
    return { id: `cli_ver_${c.tel}`, title: titulo, description: desc };
  });

  const secciones = [];
  if (filasClientes.length > 0) secciones.push({ title: 'Clientes Recientes', rows: filasClientes });
  secciones.push({
    title: 'Opciones',
    rows: [
      { id: 'cli_buscar', title: '🔍 Buscar por teléfono', description: 'Abrir ficha ingresando 10 dígitos' },
      { id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }
    ]
  });

  await enviarListaWhatsApp(phoneId, adminPhone, '👥 Clientes y Cuentas', `Total registrados: *${snap.size}*\nSelecciona un cliente para abrir su Ficha 360°:`, 'Navegación Trega', 'Ver Clientes', secciones);
}

async function mostrarFichaCliente(db, phoneId, adminPhone, tel) {
  const clienteDoc = await db.collection('clientes').doc(tel).get();
  if (!clienteDoc.exists) {
    return enviarRetorno(phoneId, adminPhone, `⚠️ No encontré ningún cliente con el número *${tel}*.`, 'cat_clientes', '⬅️ Clientes');
  }

  const c = clienteDoc.data();
  const dp = c.datosPrimarios || c.lead || {};
  const nfcSnap = await db.collection('inventario_nfc').where('clienteTelefono', '==', tel).get();

  let nfcActivos = 0, nfcSuspendidos = 0, totalEscaneos = 0;
  nfcSnap.docs.forEach(d => {
    const data = d.data();
    if (data.estado === 'asignado') nfcActivos++;
    if (data.estado === 'suspendido') nfcSuspendidos++;
    totalEscaneos += (data.escaneos || 0);
  });

  const nombreNegocio = dp.negocio || c.nombre || tel;
  const estadoBot = c.botPausado ? '⏸️ Pausado' : '🟢 Activo';
  const resumenNfc = nfcSnap.empty
    ? 'Sin hardware asignado'
    : `${nfcSnap.size} tags (${nfcActivos} 🟢 / ${nfcSuspendidos} 🔴) • 📱 ${totalEscaneos} escaneos`;

  const cuerpo = `🏪 *${nombreNegocio}*\n` +
    `📞 ${tel} • 👤 ${dp.nombreContacto || c.nombre || '-'}\n` +
    (dp.correo ? `📧 ${dp.correo}\n` : '') +
    (dp.ciudad || dp.giro ? `📍 ${dp.ciudad || '-'} • 🏷️ ${dp.giro || '-'}\n` : '') +
    `\n🤖 *Bot IA:* ${estadoBot}\n` +
    `🏷️ *NFC:* ${resumenNfc}`;

  const acciones = [
    { id: `cli_msg_${tel}`, title: '💬 Escribir mensaje', description: 'Enviar WhatsApp directo al cliente' },
    { id: `cli_nfc_asig_${tel}`, title: '🏷️ Asignar tags NFC', description: 'Vincular nuevos chips/QR a esta cuenta' }
  ];

  if (nfcActivos > 0) acciones.push({ id: `cli_nfc_pausar_${tel}`, title: '🔴 Suspender sus NFC', description: 'Pausar menú digital por falta de pago' });
  if (nfcSuspendidos > 0) acciones.push({ id: `cli_nfc_activar_${tel}`, title: '🟢 Reactivar sus NFC', description: 'Restablecer acceso al menú digital' });
  if (!nfcSnap.empty) acciones.push({ id: `cli_nfc_liberar_${tel}`, title: '🔓 Liberar sus NFC', description: 'Quitar asignación y regresar a stock' });

  acciones.push({
    id: `cli_bot_${tel}`,
    title: c.botPausado ? '▶️ Reactivar Bot IA' : '⏸️ Pausar Bot IA',
    description: 'Cambiar respuesta automática para este cliente'
  });

  const secciones = [
    { title: 'Acciones del Cliente', rows: acciones },
    {
      title: 'Navegación',
      rows: [
        { id: 'cat_clientes', title: '⬅️ Volver a Clientes', description: 'Regresar a la lista de clientes' },
        { id: 'nav_home', title: '🏠 Menú Principal', description: 'Ir al inicio' }
      ]
    }
  ];

  await enviarListaWhatsApp(phoneId, adminPhone, 'Ficha 360° de Cliente', cuerpo, 'Selecciona una acción', 'Gestionar Cuenta', secciones);
}

async function mostrarMenuHardware(db, phoneId, adminPhone) {
  const snap = await db.collection('inventario_nfc').get();
  let disponibles = 0, asignados = 0, suspendidos = 0, danados = 0, escaneos = 0;

  snap.docs.forEach(d => {
    const data = d.data();
    if (data.estado === 'disponible') disponibles++;
    else if (data.estado === 'asignado') asignados++;
    else if (data.estado === 'suspendido') suspendidos++;
    else if (data.estado === 'danado') danados++;
    escaneos += (data.escaneos || 0);
  });

  const cuerpo = `📦 *Inventario NFC / QR*\n` +
    `• Total: *${snap.size}* | 🟢 Libres: *${disponibles}*\n` +
    `• 🔵 Activos: *${asignados}* | 🔴 Pausados: *${suspendidos}*\n` +
    `• ⚠️ Dañados: *${danados}* | 📱 Escaneos: *${escaneos}*`;

  const secciones = [
    {
      title: 'Gestión de Inventario',
      rows: [
        { id: 'hw_nfc_crear', title: '➕ Crear lote NFC', description: 'Generar nuevos IDs secuenciales' },
        { id: 'hw_nfc_gestionar', title: '🔧 Gestionar Tag por ID', description: 'Ver QR, liberar, marcar dañado o eliminar' },
        { id: 'cat_clientes', title: '👥 Ir a Clientes', description: 'Asignar o liberar hardware por cuenta' }
      ]
    },
    { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }] }
  ];

  await enviarListaWhatsApp(phoneId, adminPhone, 'Hardware y Activos', cuerpo, 'Trega Hardware', 'Opciones Hardware', secciones);
}

async function mostrarMenuIA(db, phoneId, configNegocio) {
  const estadoBot = configNegocio.botActivo ? '🟢 Activo' : '🔴 Pausado';

  const secciones = [
    {
      title: 'Control de IA',
      rows: [
        { id: 'ia_toggle', title: configNegocio.botActivo ? '⏸️ Pausar Bot Global' : '▶️ Activar Bot Global', description: `Estado actual: ${estadoBot}` },
        { id: 'ia_prompt', title: '📝 Editar Prompt', description: 'Modificar personalidad e instrucciones' },
        { id: 'ia_catalogo', title: '📦 Conocimiento Extra', description: 'FAQs adicionales (precios en Servicios)' }
      ]
    },
    { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }] }
  ];

  await enviarListaWhatsApp(phoneId, configNegocio.adminPhone, '🤖 Automatización e IA', `• Bot global: *${estadoBot}*`, 'Control central de IA', 'Opciones IA', secciones);
}

async function mostrarFinanzas(db, phoneId, adminPhone) {
  const nfcSnap = await db.collection('inventario_nfc').get();
  const srv = await obtenerServicioPorId(db, 'menu_nfc');
  const clientesActivos = new Set();
  let escaneos = 0;

  nfcSnap.docs.forEach(d => {
    const data = d.data();
    if (data.estado === 'asignado' && data.clienteTelefono) clientesActivos.add(data.clienteTelefono);
    escaneos += (data.escaneos || 0);
  });

  const mrrEstimado = clientesActivos.size * (srv.costoMensual || 0);

  const texto = `💳 *Finanzas y Métricas*\n\n` +
    `• Cuentas con servicio activo: *${clientesActivos.size}*\n` +
    `• Ingreso recurrente est. (MRR): *$${mrrEstimado.toLocaleString('es-MX')} MXN/mes*\n` +
    `• Tráfico total en hardware: *${escaneos} escaneos*`;

  await enviarRetorno(phoneId, adminPhone, texto, 'nav_home', '🏠 Menú Principal');
}

async function enviarRetorno(phoneId, adminPhone, texto, idVolver, tituloVolver) {
  const botones = [{ id: idVolver, title: tituloVolver.slice(0, 20) }];
  if (idVolver !== 'nav_home') botones.push({ id: 'nav_home', title: '🏠 Menú Principal' });
  await enviarBotonesWhatsApp(phoneId, adminPhone, texto, botones);
}
