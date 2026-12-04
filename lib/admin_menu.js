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
        { id: 'cat_servicios', title: '🛍️ Servicios y Tarifas', description: 'Crear servicios, paquetes, a la medida y reglas' },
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
// ENRUTADOR DE OPCIONES INTERACTIVAS
// =========================================================
export async function procesarOpcionMenuAdmin(db, admin, phoneId, configNegocio, opcionId) {
  const negocioRef = db.collection('negocios').doc(phoneId);
  const adminPhone = configNegocio.adminPhone;

  if (opcionId === 'nav_home') {
    await negocioRef.update({ adminState: null, adminFocus: null });
    return enviarMenuPrincipal(phoneId, configNegocio, db);
  }

  // --- BANDEJA DE PENDIENTES Y MODO ENFOQUE ---
  if (opcionId === 'cat_cola') {
    await negocioRef.update({ adminState: null, adminFocus: null });
    return mostrarBandejaPendientes(db, phoneId, adminPhone);
  }

  if (opcionId.startsWith('cola_ver_')) {
    return mostrarDetalleCola(db, phoneId, adminPhone, opcionId.replace('cola_ver_', ''));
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

  // --- SERVICIOS Y TARIFAS (CONTROL TOTAL) ---
  if (opcionId === 'cat_servicios') {
    await negocioRef.update({ adminState: null });
    return mostrarMenuServicios(db, phoneId, adminPhone);
  }

  if (opcionId === 'srv_crear') {
    await negocioRef.update({ adminState: { paso: 'srv_crear_nombre', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '➕ *Nuevo Servicio*\n\n👉 *Paso 1/2:* ¿Cuál es el nombre del nuevo servicio? (ej. *Menú Web*, *Punto de Venta*):');
  }

  if (opcionId.startsWith('srv_ver::')) {
    const srvId = opcionId.split('::')[1];
    await negocioRef.update({ adminState: null });
    return mostrarDetalleServicio(db, phoneId, adminPhone, srvId);
  }

  if (opcionId.startsWith('srv_paqs::')) {
    const srvId = opcionId.split('::')[1];
    return mostrarPaquetesServicio(db, phoneId, adminPhone, srvId);
  }

  if (opcionId.startsWith('srv_paq_crear::')) {
    const srvId = opcionId.split('::')[1];
    await negocioRef.update({ adminState: { paso: 'paq_crear_nombre', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '➕ *Nuevo Paquete*\n\n👉 *Paso 1/5:* Nombre del paquete (ej. *Básico 5 mesas*):');
  }

  if (opcionId.startsWith('srv_verpaq::')) {
    const [, srvId, paqKey] = opcionId.split('::');
    await negocioRef.update({ adminState: null });
    return mostrarDetallePaquete(db, phoneId, adminPhone, srvId, paqKey);
  }

  if (opcionId.startsWith('paq_campo::')) {
    const [, srvId, paqKey, campo] = opcionId.split('::');
    if (campo === 'tipoTarifa') {
      return enviarBotonesWhatsApp(phoneId, adminPhone, `Elige el *esquema de cobro* para este paquete:`, [
        { id: `paq_settarifa::${srvId}::${paqKey}::inicial`, title: 'Solo Inicial' },
        { id: `paq_settarifa::${srvId}::${paqKey}::mensual`, title: 'Solo Mensual' },
        { id: `paq_settarifa::${srvId}::${paqKey}::ambos`, title: 'Inicial + Mensual' }
      ]);
    }

    const etiquetas = {
      nombre: 'el nuevo *nombre* del paquete',
      mesas: 'la cantidad de *unidades/mesas* (solo número)',
      precioInicial: 'el nuevo *precio inicial* en MXN (ej. `0` o `1999`)',
      costoMensual: 'el nuevo *costo mensual* en MXN (ej. `0` o `299`)',
      justificacion: 'la *justificación o beneficio* (ej. *Sin pago inicial por lanzamiento* o *1er mes gratis*)'
    };

    await negocioRef.update({ adminState: { paso: 'paq_editar_campo', datos: { srvId, paqKey, campo } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `✏️ Envía ${etiquetas[campo] || campo}:`);
  }

  if (opcionId.startsWith('paq_settarifa::')) {
    const [, srvId, paqKey, tipoTarifa] = opcionId.split('::');
    await db.collection('servicios_catalogo').doc(srvId).update({
      [`paquetes.${paqKey}.tipoTarifa`]: tipoTarifa
    });
    return enviarRetorno(phoneId, adminPhone, `✅ Esquema del paquete actualizado a *${tipoTarifa}*.`, `srv_verpaq::${srvId}::${paqKey}`, '⬅️ Ver Paquete');
  }

  if (opcionId.startsWith('paq_del::')) {
    const [, srvId, paqKey] = opcionId.split('::');
    await db.collection('servicios_catalogo').doc(srvId).update({
      [`paquetes.${paqKey}`]: admin.firestore.FieldValue.delete()
    });
    return enviarRetorno(phoneId, adminPhone, `🗑️ Paquete eliminado correctamente.`, `srv_paqs::${srvId}`, '⬅️ Paquetes');
  }

  if (opcionId.startsWith('srv_medida::')) {
    const srvId = opcionId.split('::')[1];
    const s = await obtenerServicioPorId(db, srvId);
    return enviarBotonesWhatsApp(
      phoneId,
      adminPhone,
      `📐 *Modalidad "A la medida"*\n• Estado: *${s.permiteMedida ? '🟢 Activada' : '🔴 Desactivada'}*\n• Reglas: ${s.reglasMedida || '-'}`,
      [
        { id: `srv_medida_toggle::${srvId}`, title: s.permiteMedida ? '🔴 Desactivar' : '🟢 Activar' },
        { id: `srv_medida_edit::${srvId}`, title: '✏️ Editar Reglas' },
        { id: `srv_ver::${srvId}`, title: '⬅️ Volver' }
      ]
    );
  }

  if (opcionId.startsWith('srv_medida_toggle::')) {
    const srvId = opcionId.split('::')[1];
    const s = await obtenerServicioPorId(db, srvId);
    await db.collection('servicios_catalogo').doc(srvId).update({ permiteMedida: !s.permiteMedida });
    return enviarRetorno(phoneId, adminPhone, !s.permiteMedida ? '🟢 Opción "A la medida" activada.' : '🔴 Opción "A la medida" desactivada.', `srv_ver::${srvId}`, '⬅️ Ver Servicio');
  }

  if (opcionId.startsWith('srv_medida_edit::')) {
    const srvId = opcionId.split('::')[1];
    await negocioRef.update({ adminState: { paso: 'srv_edit_medida', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '📐 Envía las *reglas y precios a la medida* que usará la IA (ej. *$250 por acrílico + $299/mes, mínimo 5 unidades*):');
  }

  if (opcionId.startsWith('srv_desc::')) {
    const srvId = opcionId.split('::')[1];
    await negocioRef.update({ adminState: { paso: 'srv_edit_desc', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🛡️ Envía el *porcentaje máximo de descuento* para retención (0 al 100):');
  }

  if (opcionId.startsWith('srv_tiempos::')) {
    const srvId = opcionId.split('::')[1];
    await negocioRef.update({ adminState: { paso: 'srv_edit_tiempos', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '⏱️ Envía el nuevo texto de *tiempos de entrega*:');
  }

  if (opcionId.startsWith('srv_cond::')) {
    const srvId = opcionId.split('::')[1];
    await negocioRef.update({ adminState: { paso: 'srv_edit_cond', datos: { srvId } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '📜 Envía las nuevas *condiciones del servicio*:');
  }

  if (opcionId.startsWith('srv_toggle::')) {
    const srvId = opcionId.split('::')[1];
    const srv = await obtenerServicioPorId(db, srvId);
    const nuevoActivo = srv.activo === false;
    await db.collection('servicios_catalogo').doc(srvId).update({ activo: nuevoActivo });
    return enviarRetorno(phoneId, adminPhone, nuevoActivo ? '🟢 Servicio *activado*.' : '🔴 Servicio *desactivado*.', `srv_ver::${srvId}`, '⬅️ Ver Servicio');
  }

  // --- CLIENTES Y CUENTAS ---
  if (opcionId === 'cat_clientes') {
    await negocioRef.update({ adminState: null });
    return mostrarListaClientes(db, phoneId, adminPhone);
  }

  if (opcionId === 'cli_buscar') {
    await negocioRef.update({ adminState: { paso: 'cli_buscar_tel', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🔍 *Buscar Cliente*\n\nEnvía el número de teléfono (10 dígitos) o escribe *cancelar*:');
  }

  if (opcionId.startsWith('cli_ver_')) {
    await negocioRef.update({ adminState: null });
    return mostrarFichaCliente(db, phoneId, adminPhone, opcionId.replace('cli_ver_', ''));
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
    return enviarRetorno(phoneId, adminPhone, nuevoPausado ? `⏸️ Bot IA *pausado* para ${tel}.` : `▶️ Bot IA *reactivado* para ${tel}.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  if (opcionId.startsWith('cli_nfc_asig_')) {
    const tel = opcionId.replace('cli_nfc_asig_', '');
    await negocioRef.update({ adminState: { paso: 'cli_nfc_cant', datos: { tel } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `🏷️ *Asignar NFC a ${tel}*\n\n👉 *Paso 1/2:* ¿Cuántos tags NFC le vamos a asignar?`);
  }

  if (opcionId.startsWith('cli_nfc_pausar_') || opcionId.startsWith('cli_nfc_activar_')) {
    const esPausar = opcionId.startsWith('cli_nfc_pausar_');
    const tel = opcionId.replace(esPausar ? 'cli_nfc_pausar_' : 'cli_nfc_activar_', '');
    const snap = await db.collection('inventario_nfc').where('clienteTelefono', '==', tel).get();
    if (snap.empty) return enviarRetorno(phoneId, adminPhone, `⚠️ El cliente *${tel}* no tiene tags NFC asignados.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');

    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, { estado: esPausar ? 'suspendido' : 'asignado' }));
    await batch.commit();
    return enviarRetorno(phoneId, adminPhone, `${esPausar ? '🔴 Suspendidos' : '🟢 Reactivados'} *${snap.size} tags NFC* de *${tel}*.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  if (opcionId.startsWith('cli_nfc_liberar_')) {
    const tel = opcionId.replace('cli_nfc_liberar_', '');
    const snap = await db.collection('inventario_nfc').where('clienteTelefono', '==', tel).get();
    if (snap.empty) return enviarRetorno(phoneId, adminPhone, `⚠️ El cliente *${tel}* no tiene tags NFC asignados.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');

    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, { estado: 'disponible', clienteTelefono: null, negocioNombre: null, urlDestino: null }));
    await batch.commit();
    return enviarRetorno(phoneId, adminPhone, `🔓 *${snap.size} tags NFC liberados* y regresados a stock.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  // --- HARDWARE Y ACTIVOS ---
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
    return enviarMensajeWhatsApp(phoneId, adminPhone, '🔧 *Gestionar Tag por ID*\n\nEnvía el ID del tag (ejemplo: `0001`):');
  }

  if (opcionId.startsWith('tag_liberar_')) {
    const tagId = opcionId.replace('tag_liberar_', '');
    await db.collection('inventario_nfc').doc(tagId).update({ estado: 'disponible', clienteTelefono: null, negocioNombre: null, urlDestino: null });
    return enviarRetorno(phoneId, adminPhone, `🟢 Tag *#${tagId}* liberado a stock.`, 'cat_hardware', '⬅️ Hardware');
  }

  if (opcionId.startsWith('tag_danado_')) {
    const tagId = opcionId.replace('tag_danado_', '');
    await db.collection('inventario_nfc').doc(tagId).update({ estado: 'danado', clienteTelefono: null, negocioNombre: null, urlDestino: null });
    return enviarRetorno(phoneId, adminPhone, `⚠️ Tag *#${tagId}* marcado como *dañado*.`, 'cat_hardware', '⬅️ Hardware');
  }

  if (opcionId.startsWith('tag_eliminar_')) {
    const tagId = opcionId.replace('tag_eliminar_', '');
    await db.collection('inventario_nfc').doc(tagId).delete();
    return enviarRetorno(phoneId, adminPhone, `🗑️ Tag *#${tagId}* eliminado del inventario.`, 'cat_hardware', '⬅️ Hardware');
  }

  // --- AUTOMATIZACIÓN E IA ---
  if (opcionId === 'cat_ia') {
    await negocioRef.update({ adminState: null });
    return mostrarMenuIA(db, phoneId, configNegocio);
  }

  if (opcionId === 'ia_toggle') {
    const nuevoEstado = !configNegocio.botActivo;
    await negocioRef.update({ botActivo: nuevoEstado });
    return enviarRetorno(phoneId, adminPhone, nuevoEstado ? '▶️ *Bot global activado.*' : '⏸️ *Bot global pausado.*', 'cat_ia', '⬅️ Volver a IA');
  }

  if (opcionId === 'ia_prompt') {
    await negocioRef.update({ adminState: { paso: 'ia_editar_prompt', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `📝 *Prompt actual:*\n${configNegocio.systemPrompt || '(Vacío)'}\n\n👉 Envía el nuevo texto:`);
  }

  if (opcionId === 'ia_catalogo') {
    await negocioRef.update({ adminState: { paso: 'ia_editar_catalogo', datos: {} } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `📦 *Conocimiento extra / FAQs*\n\n👉 Envía el texto de notas o FAQs adicionales:`);
  }

  // --- FINANZAS ---
  if (opcionId === 'cat_finanzas') {
    await negocioRef.update({ adminState: null });
    return mostrarFinanzas(db, phoneId, adminPhone);
  }

  return enviarMenuPrincipal(phoneId, configNegocio, db);
}

// =========================================================
// FLUJOS GUIADOS DEL ADMINISTRADOR
// =========================================================
export async function procesarPasoGuiadoAdmin(db, admin, phoneId, configNegocio, texto) {
  const negocioRef = db.collection('negocios').doc(phoneId);
  const adminPhone = configNegocio.adminPhone;
  const { paso, datos = {} } = configNegocio.adminState;

  // --- CREAR NUEVO SERVICIO ---
  if (paso === 'srv_crear_nombre') {
    await negocioRef.update({ adminState: { paso: 'srv_crear_cond', datos: { nombre: texto.trim() } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `👉 *Paso 2/2:* Escribe una breve descripción / condiciones para *${texto.trim()}*:`);
  }

  if (paso === 'srv_crear_cond') {
    await negocioRef.update({ adminState: null });
    const srvId = datos.nombre.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/(^_|_$)/g, '') || `srv_${Date.now()}`;

    await db.collection('servicios_catalogo').doc(srvId).set({
      nombre: datos.nombre,
      activo: true,
      tipoTarifa: 'ambos',
      costoMensual: 0,
      descuentoMaxRetencion: 15,
      permiteMedida: true,
      reglasMedida: 'Cotización personalizada según necesidades del cliente.',
      tiemposEntrega: 'Por definir según alcance.',
      condiciones: texto.trim(),
      paquetes: {}
    });

    return enviarRetorno(phoneId, adminPhone, `✅ Servicio *${datos.nombre}* creado. Ahora puedes agregarle paquetes o reglas a la medida.`, `srv_ver::${srvId}`, '🛍️ Configurar Servicio');
  }

  // --- CREAR NUEVO PAQUETE ---
  if (paso === 'paq_crear_nombre') {
    await negocioRef.update({ adminState: { paso: 'paq_crear_mesas', datos: { ...datos, nombre: texto.trim() } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '👉 *Paso 2/5:* ¿Cuántas unidades/mesas incluye? (envía `0` si no aplica):');
  }

  if (paso === 'paq_crear_mesas') {
    const mesas = parseInt(texto.replace(/\D/g, ''), 10) || 0;
    await negocioRef.update({ adminState: { paso: 'paq_crear_inicial', datos: { ...datos, mesas } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '👉 *Paso 3/5:* ¿Cuál es el *precio inicial* en MXN? (envía `0` si es solo mensualidad):');
  }

  if (paso === 'paq_crear_inicial') {
    const precioInicial = parseFloat(texto.replace(/[^0-9.]/g, '')) || 0;
    await negocioRef.update({ adminState: { paso: 'paq_crear_mensual', datos: { ...datos, precioInicial } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '👉 *Paso 4/5:* ¿Cuál es el *costo mensual* en MXN? (envía `0` si es pago único):');
  }

  if (paso === 'paq_crear_mensual') {
    const costoMensual = parseFloat(texto.replace(/[^0-9.]/g, '')) || 0;
    await negocioRef.update({ adminState: { paso: 'paq_crear_just', datos: { ...datos, costoMensual } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, '👉 *Paso 5/5:* Escribe la *justificación o beneficio* del paquete (ej. *Sin pago inicial por lanzamiento* o *1er mes gratis*):');
  }

  if (paso === 'paq_crear_just') {
    await negocioRef.update({ adminState: null });
    const paqKey = datos.nombre.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/(^_|_$)/g, '') || `paq_${Date.now()}`;
    let tipoTarifa = 'ambos';
    if (datos.precioInicial > 0 && datos.costoMensual === 0) tipoTarifa = 'inicial';
    else if (datos.precioInicial === 0 && datos.costoMensual > 0) tipoTarifa = 'mensual';

    await db.collection('servicios_catalogo').doc(datos.srvId).update({
      [`paquetes.${paqKey}`]: {
        nombre: datos.nombre,
        mesas: datos.mesas,
        tipoTarifa,
        precioInicial: datos.precioInicial,
        costoMensual: datos.costoMensual,
        justificacion: texto.trim()
      }
    });

    return enviarRetorno(phoneId, adminPhone, `✅ Paquete *${datos.nombre}* agregado correctamente.`, `srv_paqs::${datos.srvId}`, '⬅️ Paquetes');
  }

  // --- EDITAR CAMPO DE PAQUETE ---
  if (paso === 'paq_editar_campo') {
    await negocioRef.update({ adminState: null });
    let valor = texto.trim();
    if (datos.campo === 'mesas') valor = parseInt(valor.replace(/\D/g, ''), 10) || 0;
    if (datos.campo === 'precioInicial' || datos.campo === 'costoMensual') valor = parseFloat(valor.replace(/[^0-9.]/g, '')) || 0;

    await db.collection('servicios_catalogo').doc(datos.srvId).update({
      [`paquetes.${datos.paqKey}.${datos.campo}`]: valor
    });
    return enviarRetorno(phoneId, adminPhone, `✅ Campo *${datos.campo}* actualizado.`, `srv_verpaq::${datos.srvId}::${datos.paqKey}`, '⬅️ Ver Paquete');
  }

  // --- EDITAR SERVICIO ---
  if (paso === 'srv_edit_medida') {
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ reglasMedida: texto.trim() });
    return enviarRetorno(phoneId, adminPhone, '✅ Reglas "A la medida" actualizadas.', `srv_ver::${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_desc') {
    const pct = parseInt(texto.replace(/\D/g, ''), 10);
    if (isNaN(pct) || pct < 0 || pct > 100) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un porcentaje entre 0 y 100.');
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ descuentoMaxRetencion: pct });
    return enviarRetorno(phoneId, adminPhone, `✅ Descuento máximo de retención: *${pct}%*.`, `srv_ver::${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_tiempos') {
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ tiemposEntrega: texto.trim() });
    return enviarRetorno(phoneId, adminPhone, '✅ Tiempos de entrega actualizados.', `srv_ver::${datos.srvId}`, '⬅️ Ver Servicio');
  }

  if (paso === 'srv_edit_cond') {
    await negocioRef.update({ adminState: null });
    await db.collection('servicios_catalogo').doc(datos.srvId).update({ condiciones: texto.trim() });
    return enviarRetorno(phoneId, adminPhone, '✅ Condiciones actualizadas.', `srv_ver::${datos.srvId}`, '⬅️ Ver Servicio');
  }

  // --- CLIENTES Y HARDWARE ---
  if (paso === 'cli_buscar_tel') {
    const tel = limpiarTel(texto);
    if (tel.length < 10) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Número inválido. Envía 10 dígitos.');
    await negocioRef.update({ adminState: null });
    return mostrarFichaCliente(db, phoneId, adminPhone, tel);
  }

  if (paso === 'cli_enviar_msg') {
    const tel = datos.tel;
    await negocioRef.update({ adminState: null });
    const enviadoId = await enviarMensajeWhatsApp(phoneId, tel, texto);
    if (!enviadoId) return enviarRetorno(phoneId, adminPhone, `❌ No se pudo enviar a *${tel}*.`, `cli_ver_${tel}`, '⬅️ Ver Cliente');

    await db.collection('clientes').doc(tel).collection('mensajes').add({
      role: 'model', text: texto, timestamp: admin.firestore.FieldValue.serverTimestamp()
    });
    return enviarRetorno(phoneId, adminPhone, `📤 *Enviado a ${tel}:*\n"${texto}"`, `cli_ver_${tel}`, '⬅️ Ver Cliente');
  }

  if (paso === 'cli_nfc_cant') {
    const cantidad = parseInt(texto, 10);
    if (isNaN(cantidad) || cantidad < 1) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un número válido.');
    await negocioRef.update({ adminState: { paso: 'cli_nfc_url', datos: { ...datos, cantidad } } });
    return enviarMensajeWhatsApp(phoneId, adminPhone, `👉 *Paso 2/2:* Envía la URL de destino del menú:`);
  }

  if (paso === 'cli_nfc_url') {
    await negocioRef.update({ adminState: null });
    let urlDestino = texto.trim();
    if (!urlDestino.startsWith('http://') && !urlDestino.startsWith('https://')) urlDestino = 'https://' + urlDestino;

    const dispSnap = await db.collection('inventario_nfc').where('estado', '==', 'disponible').get();
    const disponibles = dispSnap.docs.sort((a, b) => a.id.localeCompare(b.id));
    if (disponibles.length < datos.cantidad) {
      return enviarRetorno(phoneId, adminPhone, `⚠️ Solo hay *${disponibles.length}* tags disponibles.`, 'cat_hardware', '📦 Hardware');
    }

    const clienteDoc = await db.collection('clientes').doc(datos.tel).get();
    const cData = clienteDoc.exists ? clienteDoc.data() : {};
    const negocioNombre = cData.datosPrimarios?.negocio || cData.lead?.negocio || cData.nombre || datos.tel;

    const seleccionados = disponibles.slice(0, datos.cantidad);
    const batch = db.batch();
    seleccionados.forEach(doc => {
      batch.update(doc.ref, { estado: 'asignado', clienteTelefono: datos.tel, negocioNombre, urlDestino, asignado_en: admin.firestore.FieldValue.serverTimestamp() });
    });
    await batch.commit();
    return enviarRetorno(phoneId, adminPhone, `✅ *${datos.cantidad} tags asignados a ${negocioNombre}*.`, `cli_ver_${datos.tel}`, '⬅️ Ver Cliente');
  }

  if (paso === 'hw_nfc_crear_cant') {
    const cantidad = parseInt(texto, 10);
    if (isNaN(cantidad) || cantidad < 1 || cantidad > 50) return enviarMensajeWhatsApp(phoneId, adminPhone, '⚠️ Envía un número entre 1 y 50.');
    await negocioRef.update({ adminState: null });

    const snap = await db.collection('inventario_nfc').get();
    let maxNum = 0;
    snap.docs.forEach(d => { const n = parseInt(d.id, 10); if (!isNaN(n) && n > maxNum) maxNum = n; });

    const batch = db.batch();
    const creados = [];
    for (let i = 1; i <= cantidad; i++) {
      const tagId = String(maxNum + i).padStart(4, '0');
      batch.set(db.collection('inventario_nfc').doc(tagId), {
        estado: 'disponible', clienteTelefono: null, negocioNombre: null, urlDestino: null, escaneos: 0, creado_en: admin.firestore.FieldValue.serverTimestamp()
      });
      creados.push(tagId);
    }
    await batch.commit();
    return enviarRetorno(phoneId, adminPhone, `🏷️ *${cantidad} tags NFC creados* (#${creados[0]} al #${creados[creados.length - 1]}).`, 'cat_hardware', '⬅️ Hardware');
  }

  if (paso === 'hw_nfc_gestionar_id') {
    await negocioRef.update({ adminState: null });
    const tagId = String(texto || '').replace(/\D/g, '').padStart(4, '0');
    const doc = await db.collection('inventario_nfc').doc(tagId).get();
    if (!doc.exists) return enviarRetorno(phoneId, adminPhone, `⚠️ El tag *#${tagId}* no existe.`, 'cat_hardware', '⬅️ Hardware');

    const d = doc.data();
    const urlPermanente = `https://trega.app/t/${tagId}`;
    const cuerpo = `🏷️ *Tag #${tagId}*\n• Estado: *${d.estado}*\n• Negocio: ${d.negocioNombre || 'Sin asignar'}\n• Destino: ${d.urlDestino || '-'}\n• Link: ${urlPermanente}`;
    await enviarBotonesWhatsApp(phoneId, adminPhone, cuerpo, [
      { id: `tag_liberar_${tagId}`, title: '🟢 Liberar a stock' },
      { id: `tag_danado_${tagId}`, title: '⚠️ Marcar Dañado' },
      { id: `tag_eliminar_${tagId}`, title: '🗑️ Eliminar stock' }
    ]);
    return;
  }

  if (paso === 'ia_editar_prompt') {
    await negocioRef.update({ systemPrompt: texto, adminState: null });
    return enviarRetorno(phoneId, adminPhone, '✅ *Prompt actualizado.*', 'cat_ia', '⬅️ Volver a IA');
  }

  if (paso === 'ia_editar_catalogo') {
    await negocioRef.update({ baseConocimiento: texto, adminState: null });
    return enviarRetorno(phoneId, adminPhone, '✅ *Conocimiento extra actualizado.*', 'cat_ia', '⬅️ Volver a IA');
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
    return enviarRetorno(phoneId, adminPhone, '✅ *Bandeja limpia.* No tienes asuntos pendientes.', 'nav_home', '🏠 Menú Principal');
  }

  const iconos = { escalacion: '🚨', retencion: '🛡️', venta: '💰', autogestion: '🔔' };
  const filas = items.map(item => ({
    id: `cola_ver_${item.id}`,
    title: `${iconos[item.tipo] || '📌'} ${(item.titulo || item.tipo).slice(0, 19)}`,
    description: (item.detalle || '').replace(/\n/g, ' ').slice(0, 70)
  }));

  await enviarListaWhatsApp(
    phoneId, adminPhone, '🔔 Bandeja de Pendientes',
    `Tienes *${items.length}* asunto(s) en cola.\nElige cuál atender primero:`,
    'Modo Enfoque Trega', 'Elegir Asunto',
    [
      { title: `Pendientes (${items.length})`, rows: filas },
      { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }] }
    ]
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

  const filas = servicios.slice(0, 7).map(s => ({
    id: `srv_ver::${s.id}`,
    title: `${s.activo === false ? '🔴' : '🟢'} ${s.nombre.slice(0, 19)}`,
    description: `Paquetes: ${Object.keys(s.paquetes || {}).length} | A la medida: ${s.permiteMedida ? 'Sí' : 'No'}`
  }));

  await enviarListaWhatsApp(
    phoneId, adminPhone, '🛍️ Servicios y Tarifas',
    'Gestiona tus servicios, paquetes y reglas desde aquí:',
    'Fuente única de verdad', 'Ver Servicios',
    [
      { title: 'Servicios Actuales', rows: filas },
      {
        title: 'Acciones',
        rows: [
          { id: 'srv_crear', title: '➕ Crear Nuevo Servicio', description: 'Dar de alta otro producto o servicio' },
          { id: 'nav_home', title: '🏠 Menú Principal', description: 'Volver al inicio' }
        ]
      }
    ]
  );
}

async function mostrarDetalleServicio(db, phoneId, adminPhone, srvId) {
  const s = await obtenerServicioPorId(db, srvId);
  const numPaqs = Object.keys(s.paquetes || {}).length;

  const cuerpo = `🛍️ *${s.nombre}* (${s.activo === false ? '🔴 Inactivo' : '🟢 Activo'})\n\n` +
    `• *Paquetes:* ${numPaqs} configurado(s)\n` +
    `• *A la medida:* ${s.permiteMedida ? '🟢 Sí' : '🔴 No'}\n` +
    `• *Desc. máx retención:* ${s.descuentoMaxRetencion || 0}%\n` +
    `• *Tiempos:* ${s.tiemposEntrega}\n` +
    `• *Condiciones:* ${s.condiciones}`;

  await enviarListaWhatsApp(
    phoneId, adminPhone, 'Configurar Servicio', cuerpo, 'Trega Catálogo', 'Editar Servicio',
    [
      {
        title: 'Opciones del Servicio',
        rows: [
          { id: `srv_paqs::${srvId}`, title: '📦 Gestionar Paquetes', description: 'Crear, editar o eliminar paquetes y tarifas' },
          { id: `srv_medida::${srvId}`, title: '📐 Opción A la Medida', description: 'Activar o editar reglas personalizadas' },
          { id: `srv_desc::${srvId}`, title: '🛡️ Desc. Máx Retención', description: `Actual: ${s.descuentoMaxRetencion || 0}%` },
          { id: `srv_tiempos::${srvId}`, title: '⏱️ Tiempos de Entrega', description: 'Editar promesa de entrega' },
          { id: `srv_cond::${srvId}`, title: '📜 Condiciones', description: 'Editar términos y alcances' },
          { id: `srv_toggle::${srvId}`, title: s.activo === false ? '🟢 Activar Servicio' : '🔴 Desactivar Servicio', description: 'Mostrar u ocultar en catálogo' }
        ]
      },
      {
        title: 'Navegación',
        rows: [
          { id: 'cat_servicios', title: '⬅️ Servicios', description: 'Volver a la lista de servicios' },
          { id: 'nav_home', title: '🏠 Menú Principal', description: 'Ir al inicio' }
        ]
      }
    ]
  );
}

async function mostrarPaquetesServicio(db, phoneId, adminPhone, srvId) {
  const s = await obtenerServicioPorId(db, srvId);
  const filas = Object.entries(s.paquetes || {}).slice(0, 7).map(([key, p]) => ({
    id: `srv_verpaq::${srvId}::${key}`,
    title: p.nombre.slice(0, 24),
    description: `Ini: $${p.precioInicial || 0} | Mes: $${p.costoMensual ?? s.costoMensual ?? 0} (${p.tipoTarifa || 'ambos'})`.slice(0, 72)
  }));

  const secciones = [];
  if (filas.length > 0) secciones.push({ title: 'Paquetes Existentes', rows: filas });
  secciones.push({
    title: 'Acciones',
    rows: [
      { id: `srv_paq_crear::${srvId}`, title: '➕ Agregar Paquete', description: 'Crear un nuevo paquete con sus propias reglas' },
      { id: `srv_ver::${srvId}`, title: '⬅️ Volver al Servicio', description: 'Regresar' }
    ]
  });

  await enviarListaWhatsApp(phoneId, adminPhone, '📦 Paquetes', `Paquetes de *${s.nombre}*:`, 'Trega Tarifas', 'Gestionar Paquetes', secciones);
}

async function mostrarDetallePaquete(db, phoneId, adminPhone, srvId, paqKey) {
  const s = await obtenerServicioPorId(db, srvId);
  const p = s.paquetes?.[paqKey];
  if (!p) return enviarRetorno(phoneId, adminPhone, '⚠️ Paquete no encontrado.', `srv_paqs::${srvId}`, '⬅️ Paquetes');

  const cuerpo = `📦 *${p.nombre}*\n\n` +
    `• *Unidades/Mesas:* ${p.mesas || 0}\n` +
    `• *Esquema:* ${p.tipoTarifa || 'ambos'}\n` +
    `• *Precio Inicial:* $${p.precioInicial || 0} MXN\n` +
    `• *Mensualidad:* $${p.costoMensual ?? s.costoMensual ?? 0} MXN\n` +
    `• *Beneficio/Motivo:* ${p.justificacion || '(Sin definir)'}`;

  await enviarListaWhatsApp(
    phoneId, adminPhone, 'Editar Paquete', cuerpo, 'Control Total', 'Editar Campo',
    [
      {
        title: 'Modificar Paquete',
        rows: [
          { id: `paq_campo::${srvId}::${paqKey}::nombre`, title: '✏️ Nombre', description: 'Cambiar nombre del paquete' },
          { id: `paq_campo::${srvId}::${paqKey}::mesas`, title: '🔢 Unidades / Mesas', description: 'Cambiar cantidad incluida' },
          { id: `paq_campo::${srvId}::${paqKey}::tipoTarifa`, title: '🔄 Esquema de Cobro', description: 'Solo inicial, solo mensual o ambos' },
          { id: `paq_campo::${srvId}::${paqKey}::precioInicial`, title: '💰 Precio Inicial', description: `Actual: $${p.precioInicial || 0}` },
          { id: `paq_campo::${srvId}::${paqKey}::costoMensual`, title: '💵 Costo Mensual', description: `Actual: $${p.costoMensual ?? s.costoMensual ?? 0}` },
          { id: `paq_campo::${srvId}::${paqKey}::justificacion`, title: '💡 Beneficio / Motivo', description: 'Explicar por qué funciona así este plan' },
          { id: `paq_del::${srvId}::${paqKey}`, title: '🗑️ Eliminar Paquete', description: 'Quitar este paquete del servicio' }
        ]
      },
      { title: 'Navegación', rows: [{ id: `srv_paqs::${srvId}`, title: '⬅️ Volver a Paquetes', description: 'Regresar' }] }
    ]
  );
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

  await enviarListaWhatsApp(phoneId, adminPhone, '👥 Clientes y Cuentas', `Total registrados: *${snap.size}*`, 'Navegación Trega', 'Ver Clientes', secciones);
}

async function mostrarFichaCliente(db, phoneId, adminPhone, tel) {
  const clienteDoc = await db.collection('clientes').doc(tel).get();
  if (!clienteDoc.exists) return enviarRetorno(phoneId, adminPhone, `⚠️ Cliente *${tel}* no encontrado.`, 'cat_clientes', '⬅️ Clientes');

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

  const cuerpo = `🏪 *${dp.negocio || c.nombre || tel}*\n` +
    `📞 ${tel} • 👤 ${dp.nombreContacto || c.nombre || '-'}\n` +
    (dp.correo ? `📧 ${dp.correo}\n` : '') +
    `\n🤖 *Bot IA:* ${c.botPausado ? '⏸️ Pausado' : '🟢 Activo'}\n` +
    `🏷️ *NFC:* ${nfcSnap.empty ? 'Sin hardware' : `${nfcSnap.size} tags (${nfcActivos} 🟢 / ${nfcSuspendidos} 🔴) • 📱 ${totalEscaneos} escaneos`}`;

  const acciones = [
    { id: `cli_msg_${tel}`, title: '💬 Escribir mensaje', description: 'Enviar WhatsApp directo al cliente' },
    { id: `cli_nfc_asig_${tel}`, title: '🏷️ Asignar tags NFC', description: 'Vincular nuevos chips/QR' }
  ];
  if (nfcActivos > 0) acciones.push({ id: `cli_nfc_pausar_${tel}`, title: '🔴 Suspender sus NFC', description: 'Pausar menú digital' });
  if (nfcSuspendidos > 0) acciones.push({ id: `cli_nfc_activar_${tel}`, title: '🟢 Reactivar sus NFC', description: 'Restablecer acceso' });
  if (!nfcSnap.empty) acciones.push({ id: `cli_nfc_liberar_${tel}`, title: '🔓 Liberar sus NFC', description: 'Regresar tags a stock' });
  acciones.push({ id: `cli_bot_${tel}`, title: c.botPausado ? '▶️ Reactivar Bot IA' : '⏸️ Pausar Bot IA', description: 'Cambiar respuesta automática' });

  await enviarListaWhatsApp(phoneId, adminPhone, 'Ficha 360° de Cliente', cuerpo, 'Selecciona una acción', 'Gestionar Cuenta', [
    { title: 'Acciones', rows: acciones },
    { title: 'Navegación', rows: [{ id: 'cat_clientes', title: '⬅️ Clientes', description: 'Volver' }, { id: 'nav_home', title: '🏠 Menú Principal', description: 'Inicio' }] }
  ]);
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

  const cuerpo = `📦 *Inventario NFC / QR*\n• Total: *${snap.size}* | 🟢 Libres: *${disponibles}*\n• 🔵 Activos: *${asignados}* | 🔴 Pausados: *${suspendidos}*\n• ⚠️ Dañados: *${danados}* | 📱 Escaneos: *${escaneos}*`;

  await enviarListaWhatsApp(phoneId, adminPhone, 'Hardware y Activos', cuerpo, 'Trega Hardware', 'Opciones Hardware', [
    {
      title: 'Gestión',
      rows: [
        { id: 'hw_nfc_crear', title: '➕ Crear lote NFC', description: 'Generar nuevos IDs secuenciales' },
        { id: 'hw_nfc_gestionar', title: '🔧 Gestionar Tag por ID', description: 'Ver QR, liberar, dañado o eliminar' },
        { id: 'cat_clientes', title: '👥 Ir a Clientes', description: 'Asignar o liberar por cuenta' }
      ]
    },
    { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Inicio' }] }
  ]);
}

async function mostrarMenuIA(db, phoneId, configNegocio) {
  const estadoBot = configNegocio.botActivo ? '🟢 Activo' : '🔴 Pausado';
  await enviarListaWhatsApp(phoneId, configNegocio.adminPhone, '🤖 Automatización e IA', `• Bot global: *${estadoBot}*`, 'Control IA', 'Opciones IA', [
    {
      title: 'Control de IA',
      rows: [
        { id: 'ia_toggle', title: configNegocio.botActivo ? '⏸️ Pausar Bot Global' : '▶️ Activar Bot Global', description: `Actual: ${estadoBot}` },
        { id: 'ia_prompt', title: '📝 Editar Prompt', description: 'Modificar personalidad' },
        { id: 'ia_catalogo', title: '📦 Conocimiento Extra', description: 'FAQs adicionales' }
      ]
    },
    { title: 'Navegación', rows: [{ id: 'nav_home', title: '🏠 Menú Principal', description: 'Inicio' }] }
  ]);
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
  const texto = `💳 *Finanzas y Métricas*\n\n• Cuentas activas: *${clientesActivos.size}*\n• Ingreso mensual est.: *$${mrrEstimado.toLocaleString('es-MX')} MXN*\n• Escaneos totales: *${escaneos}*`;
  await enviarRetorno(phoneId, adminPhone, texto, 'nav_home', '🏠 Menú Principal');
}

async function enviarRetorno(phoneId, adminPhone, texto, idVolver, tituloVolver) {
  const botones = [{ id: idVolver, title: tituloVolver.slice(0, 20) }];
  if (idVolver !== 'nav_home') botones.push({ id: 'nav_home', title: '🏠 Menú Principal' });
  await enviarBotonesWhatsApp(phoneId, adminPhone, texto, botones);
}
