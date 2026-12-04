/* Dashboard de consulta de la base diaria CENACE. Sin dependencias salvo Plotly. */
"use strict";

const estado = {
  resumen: [], curva: [], detalle: [], mensual: [], anual: [], operativo: [], hidro: [], huecos: [], capacidad: [], meta: null,
  tr: { resumen: [], curva: [], detalle: [] }, // capturas de tiempo real
  rango: { desde: null, hasta: null }, dia: null, periodo: { desde: null, hasta: null },
  drill: { fuente: "", central: "" },
  vista: "diario", tablas: {}, modoTabla: {},
};

const FUENTES = [
  { clave: "hidraulica", nombre: "Hidráulica", color: "--serie-hidro" },
  { clave: "termica", nombre: "Térmica", color: "--serie-termica" },
  { clave: "no_convencional", nombre: "No convencional", color: "--serie-noconv" },
  { clave: "importacion", nombre: "Importación", color: "--serie-import" },
];

// Desglose de cada fuente según diario_detalle.csv, con un color fijo por central (en orden de
// la paleta categórica) para que no cambie al filtrar. Las centrales que no estén aquí van en gris.
const DESGLOSE = {
  hidraulica: [
    ["Coca Codo", "--cat-1"], ["Paute", "--cat-2"], ["Sopladora", "--cat-3"], ["Mazar", "--cat-4"],
    ["San Francisco", "--cat-5"], ["Agoyán", "--cat-6"], ["Delsitanisagua", "--cat-7"], ["Minas San Francisco", "--cat-8"],
  ],
  termica: [["Térmica", "--cat-2"], ["Gas Natural", "--cat-3"]],
  no_convencional: [["Renovable", "--cat-3"]],
};
// En el detalle de CENACE, "Renovable" es la producción no convencional; lo demás del grupo térmico es térmica.
const fuenteDe = (d) => (d.grupo === "hidraulica" ? "hidraulica" : /renovable/i.test(d.nombre) ? "no_convencional" : "termica");

// Capacidad instalada de cada central (MW, según CELEC EP; data/capacidad_centrales.csv), por su nombre en el
// detalle de CENACE. Lo máximo que puede generar en un día es esa capacidad funcionando las 24 horas.
// "Otras Hidro", "Térmica", "Gas Natural" y "Renovable" son grupos sin una capacidad fija: no tienen máximo.
const capacidadMW = (nombre) => num(estado.capacidad.find((c) => c.nombre === nombre)?.capacidad_instalada_mw) || null;
const maximoDiarioMWh = (nombre) => (capacidadMW(nombre) ? capacidadMW(nombre) * 24 : null);
// Demanda media del día en MW: la energía demandada (producción − exportación) repartida en 24 h.
const demandaMedia = (f) => (num(f.produccion_total_mwh) == null ? null : (num(f.produccion_total_mwh) - (num(f.exportacion_mwh) || 0)) / 24);
const usoDe = (mwh, nombre) => (mwh == null || !maximoDiarioMWh(nombre) ? null : (100 * mwh) / maximoDiarioMWh(nombre));

// ---------------------------------------------------------------- utilidades

function parseCSV(texto) {
  texto = texto.replace(/^﻿/, "");
  const filas = [];
  let fila = [], campo = "", comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (comillas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; }
      else if (c === '"') comillas = false;
      else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === ",") { fila.push(campo); campo = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && texto[i + 1] === "\n") i++;
      fila.push(campo); filas.push(fila); fila = []; campo = "";
    } else campo += c;
  }
  if (campo || fila.length) { fila.push(campo); filas.push(fila); }
  const [cab, ...resto] = filas.filter((f) => f.length > 1 || f[0]);
  return resto.map((f) => Object.fromEntries(cab.map((k, i) => [k, f[i] ?? ""])));
}

const num = (v) => (v === "" || v == null ? null : Number(v));
// Un valor que se redondea a cero se muestra sin signo ("0,00", no "-0,00").
const fmt = (v, dec = 0) => (v == null || Number.isNaN(v) ? "—" :
  new Intl.NumberFormat("es-EC", { minimumFractionDigits: dec, maximumFractionDigits: dec })
    .format(Math.abs(v) < 0.5 * 10 ** -dec ? 0 : v));
const pct = (a, b) => (b ? fmt((100 * a) / b, 1) + " %" : "—");
// El dashboard muestra toda la energía en GWh (los CSV siguen en MWh, la unidad de CENACE) y la potencia en MW.
// Un decimal; dos si el valor es menor que 10 GWh, para que no se pierdan Mazar, la importación o las renovables.
const aGWh = (mwh) => (mwh == null ? null : mwh / 1000);
const fmtGWh = (mwh) => { const g = aGWh(mwh); return fmt(g, Math.abs(g) < 10 ? 2 : 1); };
const fmtGWhTabla = (mwh) => fmt(aGWh(mwh), 2);
const dias = (n) => `${n} ${n === 1 ? "día" : "días"}`;
const aFecha = (iso) => new Date(iso + "T00:00:00Z");
const isoDe = (d) => d.toISOString().slice(0, 10);
const fechaLarga = (iso) => new Intl.DateTimeFormat("es-EC", {
  weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(aFecha(iso));
const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const MESES_LARGOS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function css(variable) {
  return getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
}

function el(tag, attrs = {}, ...hijos) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v; else if (k === "html") n.innerHTML = v; else n.setAttribute(k, v);
  }
  for (const h of hijos) n.append(h);
  return n;
}

function tile(etiqueta, valor, unidad = "", detalle = "") {
  return el("div", { class: "tile" },
    el("div", { class: "etiqueta" }, etiqueta),
    el("div", { class: "valor", html: `${valor}${unidad ? `<small>${unidad}</small>` : ""}` }),
    el("div", { class: "detalle" }, detalle));
}

// Eje de fechas diario: marcas de día completo (nunca horas), unas 10 como máximo.
const ejeDias = (n) => ({ type: "date", tickformat: "%d %b", hoverformat: "%a %d %b %Y", dtick: 86400000 * Math.max(1, Math.ceil(n / 10)) });

// Rellena días faltantes con null para que las líneas no unan fechas lejanas.
function serieCompleta(filas, desde, hasta) {
  const porFecha = new Map(filas.map((f) => [f.fecha, f]));
  const salida = [];
  for (let d = aFecha(desde); d <= aFecha(hasta); d.setUTCDate(d.getUTCDate() + 1)) {
    const iso = isoDe(d);
    salida.push(porFecha.get(iso) || { fecha: iso, _vacio: true });
  }
  return salida;
}

// ---------------------------------------------------------------- Plotly

function layoutBase(extra = {}) {
  const tinta2 = css("--tinta-2"), rejilla = css("--rejilla"), eje = css("--eje");
  return {
    paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
    font: { family: 'system-ui, -apple-system, "Segoe UI", sans-serif', size: 12, color: tinta2 },
    margin: { l: 56, r: 12, t: 8, b: 40 },
    separators: ",.",
    hovermode: "x unified",
    hoverlabel: { bgcolor: css("--superficie"), bordercolor: css("--borde"), font: { color: css("--tinta") } },
    legend: { orientation: "h", x: 0, y: 1.02, yanchor: "bottom", font: { color: tinta2 }, traceorder: "normal" },
    xaxis: { gridcolor: rejilla, linecolor: eje, tickcolor: eje, showgrid: false, zeroline: false },
    yaxis: { gridcolor: rejilla, linecolor: eje, zeroline: true, zerolinecolor: eje, rangemode: "tozero",
      tickformat: ",~r" },
    bargap: 0.25, barcornerradius: 4,
    ...extra,
  };
}

const CONFIG = { displayModeBar: false, responsive: true, locale: "es" };

function registrarLocale() {
  Plotly.register({
    moduleType: "locale", name: "es", dictionary: {},
    format: {
      days: ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"],
      shortDays: ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"],
      months: MESES_LARGOS,
      shortMonths: MESES, date: "%d/%m/%Y", decimal: ",", thousands: ".",
    },
  });
}

function dibujar(id, trazas, layout, tabla) {
  estado.tablas[id] = tabla;
  const nodo = document.getElementById(id);
  if (estado.modoTabla[id]) { mostrarTabla(id); return; }
  if (!trazas.length || trazas.every((t) => !(t.y || t.x || []).some((v) => v != null))) {
    Plotly.purge(nodo); nodo.innerHTML = '<p class="vacio">Sin datos para este filtro.</p>'; return;
  }
  // Plotly.react actualiza en el lugar; solo se limpia si el nodo tenía otro contenido.
  if (!nodo.classList.contains("js-plotly-plot")) nodo.innerHTML = "";
  Plotly.react(nodo, trazas, layout, CONFIG);
}

function construirTabla({ columnas, filas }) {
  const t = el("table");
  t.append(el("thead", {}, el("tr", {}, ...columnas.map((c) => el("th", {}, c.titulo)))));
  const cuerpo = el("tbody");
  for (const f of filas) cuerpo.append(el("tr", {}, ...columnas.map((c) => el("td", {}, c.fmt ? c.fmt(f[c.clave], f) : f[c.clave] ?? ""))));
  t.append(cuerpo);
  return el("div", { class: "tabla-contenedor" }, t);
}

function mostrarTabla(id) {
  const nodo = document.getElementById(id);
  Plotly.purge(nodo);
  nodo.innerHTML = "";
  nodo.style.height = "auto";
  nodo.append(construirTabla(estado.tablas[id] || { columnas: [], filas: [] }));
}

// ---------------------------------------------------------------- vista: serie diaria

function filasEnRango() {
  const { desde, hasta } = estado.rango;
  return estado.resumen.filter((f) => f.fecha >= desde && f.fecha <= hasta);
}

// Series del nivel elegido: todas las fuentes, las centrales de una fuente o una central.
// Cada serie es { nombre, color, valores: Map(fecha -> MWh; se dibujan en GWh), destino: nivel al que baja al hacer clic }.
function seriesDiarias(filas) {
  const { fuente, central } = estado.drill;
  const delResumen = (clave) => new Map(filas.map((f) => [f.fecha, num(f[`${clave}_mwh`])]));
  if (!fuente) {
    return FUENTES.map((s) => ({
      nombre: s.nombre, color: s.color, valores: delResumen(s.clave), destino: DESGLOSE[s.clave] ? { fuente: s.clave, central: "" } : null,
    }));
  }
  const info = FUENTES.find((s) => s.clave === fuente);
  if (!DESGLOSE[fuente]) return [{ nombre: info.nombre, color: info.color, valores: delResumen(fuente), destino: null }];

  const fechas = new Set(filas.map((f) => f.fecha));
  const detalle = estado.detalle.filter((d) => fechas.has(d.fecha) && fuenteDe(d) === fuente);
  const diasConDetalle = [...new Set(detalle.map((d) => d.fecha))];
  // CENACE omite la central que no generó ese día: cuenta como 0, no como dato faltante.
  const sumar = (incluye) => {
    const valores = new Map(diasConDetalle.map((f) => [f, 0]));
    for (const d of detalle) if (incluye(d.nombre)) valores.set(d.fecha, valores.get(d.fecha) + num(d.mwh));
    return valores;
  };
  const colorDe = (nombre) => DESGLOSE[fuente].find(([n]) => n === nombre)?.[1] || "--otras";
  if (central) return [{ nombre: central, color: colorDe(central), valores: sumar((n) => n === central), destino: null }];

  // Las centrales con nombre fijo conservan su color; el resto se agrupa en gris.
  const fijas = DESGLOSE[fuente].map(([n]) => n);
  const series = DESGLOSE[fuente].map(([nombre, color]) => ({
    nombre, color, valores: sumar((n) => n === nombre), destino: { fuente, central: nombre },
  }));
  const resto = [...new Set(detalle.map((d) => d.nombre).filter((n) => !fijas.includes(n)))];
  if (resto.length) {
    series.push({
      nombre: resto.length === 1 ? resto[0] : "Otras", color: "--otras", valores: sumar((n) => resto.includes(n)),
      destino: resto.length === 1 ? { fuente, central: resto[0] } : null,
    });
  }
  return series.filter((s) => [...s.valores.values()].some((v) => v > 0));
}

// Días que CENACE se saltó en su pestaña diaria y de los que hay captura de su tiempo real.
function diasPreliminares() {
  const oficiales = estado.resumen.map((f) => f.fecha);
  const ultimo = oficiales[oficiales.length - 1];
  return estado.tr.resumen.map((f) => f.fecha).filter((f) => ultimo && f < ultimo && !oficiales.includes(f));
}
const diasConsulta = () => [...estado.resumen.map((f) => f.fecha), ...diasPreliminares()].sort();

// Días que CENACE no publicó (saltos de su pestaña diaria) que tocan el rango elegido.
function huecosEnRango(desde, hasta) {
  return estado.huecos.filter((h) => h.desde <= hasta && h.hasta >= desde);
}

// Tramos de días seguidos sin publicar de un salto. Si el acumulado anual de CENACE vino incompleto,
// una fila junta dos saltos (p. ej. 19 y 21 de noviembre) y el día publicado en medio no cuenta.
function tramosDelHueco(h) {
  const publicados = new Set(estado.resumen.map((f) => f.fecha));
  const tramos = [];
  for (let d = h.desde; d <= h.hasta; d = sumarDias(d, 1)) {
    if (publicados.has(d)) continue;
    const t = tramos[tramos.length - 1];
    if (t && sumarDias(t.hasta, 1) === d) { t.hasta = d; t.dias++; } else tramos.push({ desde: d, hasta: d, dias: 1 });
  }
  return tramos;
}
const periodoHueco = (h) => tramosDelHueco(h)
  .map((t) => (t.desde === t.hasta ? `el ${fechaLarga(t.desde)}` : `del ${fechaLarga(t.desde)} al ${fechaLarga(t.hasta)}`))
  .join(" y ");

function bandasHuecos(huecos, pxPorDia) {
  const tramos = huecos.flatMap(tramosDelHueco);
  return {
    shapes: tramos.map((t) => ({
      type: "rect", xref: "x", yref: "paper", x0: `${sumarDias(t.desde, -1)} 12:00`, x1: `${t.hasta} 12:00`, y0: 0, y1: 1,
      fillcolor: css("--otras"), opacity: 0.25, line: { width: 0 }, layer: "below",
    })),
    annotations: tramos.filter((t) => pxPorDia * t.dias >= 60).map((t) => ({
      xref: "x", yref: "paper", x: `${t.desde} 12:00`, xanchor: t.dias > 1 ? "center" : "auto", y: 1, yanchor: "top", showarrow: false,
      text: "sin publicar", font: { color: css("--tinta-2"), size: 11 },
    })),
  };
}

const hoyEcuador = () => isoDe(new Date(Date.now() - 5 * 3600 * 1000));
const rezagoDias = (iso) => Math.round((aFecha(hoyEcuador()) - aFecha(iso)) / 86400000);

function avisoDiario(huecos) {
  const partes = [];
  const ultimo = estado.resumen[estado.resumen.length - 1]?.fecha;
  // CENACE suele publicar con 2 o 3 días de rezago; más que eso se avisa.
  if (ultimo && rezagoDias(ultimo) > 3) {
    partes.push(`CENACE no ha publicado días más recientes: su último día es el ${fechaLarga(ultimo)}, hace ${dias(rezagoDias(ultimo))}. El robot revisa su página cada 2 horas y agregará los días en cuanto aparezcan.`);
  }
  for (const h of huecos.slice(-3)) {
    const separados = tramosDelHueco(h).length > 1;
    const cuanto = separados ? `Su acumulado anual vino incompleto y no permite separarlos: entre los ${h.dias} días sumaron`
      : `Según su acumulado anual, ${+h.dias === 1 ? "ese día sumó" : `esos ${h.dias} días sumaron`}`;
    partes.push(`CENACE no publicó el detalle ${periodoHueco(h)}. ${cuanto} ` +
      `${fmtGWh(num(h.produccion_total_mwh))} GWh: hidráulica ${fmtGWh(num(h.hidraulica_mwh))}, térmica ${fmtGWh(num(h.termica_mwh))}, no convencional ${fmtGWh(num(h.no_convencional_mwh))} e importación ${fmtGWh(num(h.importacion_mwh))}.`);
    const conCaptura = diasPreliminares().filter((f) => f >= h.desde && f <= h.hasta);
    if (conCaptura.length) {
      partes.push(`En "Consulta por día" hay una captura preliminar de ${conCaptura.map(fechaLarga).join(" y del ")}.`);
    }
  }
  const nodo = document.getElementById("aviso-diario");
  nodo.textContent = partes.join(" ");
  nodo.hidden = !partes.length;
}

function centralesDe(fuente) {
  const fijas = (DESGLOSE[fuente] || []).map(([n]) => n);
  const todas = [...new Set(estado.detalle.filter((d) => fuenteDe(d) === fuente).map((d) => d.nombre))];
  return [...fijas.filter((n) => todas.includes(n)), ...todas.filter((n) => !fijas.includes(n))];
}

function irA(destino) {
  estado.drill = { fuente: destino.fuente || "", central: destino.central || "" };
  sincronizarDrill();
  renderDiario();
}

function sincronizarDrill() {
  const { fuente, central } = estado.drill;
  const selFuente = document.getElementById("drill-fuente");
  const selCentral = document.getElementById("drill-central");
  selFuente.value = fuente;
  const opciones = fuente && DESGLOSE[fuente] ? centralesDe(fuente) : [];
  selCentral.replaceChildren(el("option", { value: "" }, opciones.length ? "Todas" : "—"),
    ...opciones.map((n) => el("option", { value: n }, n)));
  selCentral.disabled = !opciones.length;
  selCentral.value = central;

  // Ruta de navegación: cada nivel anterior es un botón para volver.
  const niveles = [{ texto: "Todas las fuentes", destino: {} }];
  if (fuente) niveles.push({ texto: FUENTES.find((s) => s.clave === fuente).nombre, destino: { fuente } });
  if (central) niveles.push({ texto: central, destino: { fuente, central } });
  document.getElementById("ruta-diario").replaceChildren(...niveles.flatMap((n, i) => {
    const ultimo = i === niveles.length - 1;
    const nodo = ultimo ? el("span", { "aria-current": "page" }, n.texto) : el("button", { type: "button" }, n.texto);
    if (!ultimo) nodo.addEventListener("click", () => irA(n.destino));
    return i ? [el("span", { class: "separador", "aria-hidden": "true" }, "›"), nodo] : [nodo];
  }));
}

function renderDiario() {
  const filas = filasEnRango();
  const { desde, hasta } = estado.rango;
  const { fuente, central } = estado.drill;
  const series = seriesDiarias(filas);
  const nombreFuente = FUENTES.find((s) => s.clave === fuente)?.nombre;
  const huecos = huecosEnRango(desde, hasta);
  avisoDiario(huecos);

  // Indicadores según el nivel.
  const total = filas.reduce((s, f) => s + (num(f.produccion_total_mwh) || 0), 0);
  const suma = (k) => filas.reduce((s, f) => s + (num(f[k]) || 0), 0);
  const sinDetalle = huecos.reduce((s, h) => s + +h.dias, 0);
  const nDias = dias(filas.length);
  const textoDias = `${nDias} con datos${sinDetalle ? ` · ${sinDetalle} sin publicar` : ""}`;
  let tiles;
  if (!fuente) {
    const pico = filas.reduce((m, f) => (num(f.demanda_max_mw) > (m ? num(m.demanda_max_mw) : -1) ? f : m), null);
    const neto = suma("importacion_mwh") - suma("exportacion_mwh");
    tiles = [
      tile("Producción total", fmtGWh(total), "GWh", textoDias),
      tile("Hidráulica", pct(suma("hidraulica_mwh"), total), "", `${fmtGWh(suma("hidraulica_mwh"))} GWh`),
      tile("Térmica", pct(suma("termica_mwh"), total), "", `${fmtGWh(suma("termica_mwh"))} GWh`),
      tile("Demanda máxima", pico ? fmt(num(pico.demanda_max_mw)) : "—", "MW",
        pico ? `${fechaLarga(pico.fecha)}, ${pico.hora_demanda_max}` : ""),
      tile("Intercambio neto", fmtGWh(neto), "GWh", neto >= 0 ? "importación neta" : "exportación neta"),
    ];
  } else {
    // Energía del nivel por día y totales para comparar con el nivel superior.
    const porDia = filas.map((f) => ({ fecha: f.fecha, mwh: series.reduce((s, x) => s + (x.valores.get(f.fecha) || 0), 0) }));
    const energia = porDia.reduce((s, d) => s + d.mwh, 0);
    const max = porDia.reduce((m, d) => (!m || d.mwh > m.mwh ? d : m), null);
    const min = porDia.reduce((m, d) => (!m || d.mwh < m.mwh ? d : m), null);
    const promedio = filas.length ? energia / filas.length : 0;
    const totalFuente = suma(`${fuente}_mwh`);
    tiles = [
      tile(central ? `Producción ${central}` : nombreFuente, fmtGWh(energia), "GWh", textoDias),
      tile("Promedio diario", fmtGWh(promedio), "GWh", `≈ ${fmt(promedio / 24)} MW en promedio`),
      ...(central && maximoDiarioMWh(central) ? [tile("Uso de la capacidad", pct(energia, maximoDiarioMWh(central) * filas.length), "",
        `${fmtGWh(energia)} de ${fmtGWh(maximoDiarioMWh(central) * filas.length)} GWh posibles (${fmt(capacidadMW(central))} MW × 24 h × ${nDias})`)] : []),
      central
        ? tile(`Participación en ${nombreFuente.toLowerCase()}`, pct(energia, totalFuente), "", `de ${fmtGWh(totalFuente)} GWh`)
        : tile("Participación en la producción", pct(energia, total), "", `de ${fmtGWh(total)} GWh`),
    ];
    if (!central && series.length > 1) {
      const principal = series.map((s) => ({ s, mwh: [...s.valores.values()].reduce((a, b) => a + b, 0) }))
        .sort((a, b) => b.mwh - a.mwh)[0];
      tiles.push(tile("Mayor aporte", principal.s.nombre, "", `${pct(principal.mwh, energia)} de ${nombreFuente.toLowerCase()}`));
    }
    const que = fuente === "importacion" ? "importación" : "producción";
    tiles.push(tile(`Día de mayor ${que}`, max ? fmtGWh(max.mwh) : "—", "GWh", max ? fechaLarga(max.fecha) : ""));
    if (central || series.length === 1) {
      tiles.push(tile(`Día de menor ${que}`, min ? fmtGWh(min.mwh) : "—", "GWh", min ? fechaLarga(min.fecha) : ""));
    }
  }
  document.getElementById("tiles-diario").replaceChildren(...tiles);

  const titulos = {
    "": "Producción diaria por fuente",
    hidraulica: "Producción hidroeléctrica diaria por central",
    termica: "Producción térmica diaria por tipo",
    no_convencional: "Producción no convencional diaria",
    importacion: "Importación diaria",
  };
  document.getElementById("titulo-produccion").textContent = central ? `${central}: producción diaria` : titulos[fuente];
  const clicable = series.some((s) => s.destino);
  document.getElementById("pista-produccion").textContent = clicable
    ? "Haz clic en una barra para ver su detalle." : "";

  const completa = filas.length ? serieCompleta(filas, desde, hasta) : [];
  const x = completa.map((f) => f.fecha);
  // Con rangos largos cada barra mide pocos píxeles: sin separador para que no desaparezca.
  const nodo = document.getElementById("g-produccion");
  const pxPorDia = (nodo.clientWidth - 70) / Math.max(completa.length, 1);
  const separador = pxPorDia >= 8 ? 1.5 : 0;
  const trazas = series.map((s) => {
    const mwh = completa.map((f) => (f._vacio ? null : s.valores.get(f.fecha) ?? null));
    return {
      type: "bar", name: s.nombre, x, y: mwh.map(aGWh),
      customdata: mwh.map((v) => `${fmtGWh(v)} GWh${usoDe(v, s.nombre) == null ? "" : ` (${fmt(usoDe(v, s.nombre))} % de su capacidad)`}`),
      marker: { color: css(s.color), line: { color: css("--superficie"), width: separador } },
      hovertemplate: `${s.nombre}: %{customdata}<extra></extra>`,
    };
  });
  // Con una central elegida, una línea marca lo máximo que podía generar cada día (capacidad × 24 h).
  const bandas = bandasHuecos(huecos, pxPorDia);
  const tope = central ? maximoDiarioMWh(central) : null;
  if (tope) {
    bandas.shapes.push({ type: "line", xref: "paper", x0: 0, x1: 1, yref: "y", y0: aGWh(tope), y1: aGWh(tope),
      line: { color: css("--tinta-2"), width: 1.5, dash: "dash" } });
    bandas.annotations.push({ xref: "paper", x: 1, xanchor: "right", yref: "y", y: aGWh(tope), yanchor: "bottom", showarrow: false,
      text: `Máximo posible: ${fmtGWh(tope)} GWh al día (${fmt(capacidadMW(central))} MW × 24 h)`, font: { color: css("--tinta-2"), size: 11 } });
  }
  dibujar("g-produccion", trazas, layoutBase({
    barmode: "stack", showlegend: series.length > 1, xaxis: { ...layoutBase().xaxis, ...ejeDias(completa.length) },
    ...(tope ? { yaxis: { ...layoutBase().yaxis,
      range: [0, 1.08 * Math.max(aGWh(tope), ...trazas.flatMap((t) => t.y.filter((v) => v != null)))] } } : {}),
    ...bandas,
  }), {
    columnas: [
      { clave: "fecha", titulo: "Fecha" },
      ...series.map((s, i) => ({ clave: `s${i}`, titulo: `${s.nombre} (GWh)`, fmt: fmtGWhTabla })),
      ...(series.length > 1 ? [{ clave: "total", titulo: "Total (GWh)", fmt: fmtGWhTabla }] : []),
      ...(tope ? [{ clave: "s0", titulo: "Uso de la capacidad (%)", fmt: (v) => fmt(usoDe(v, central), 1) }] : []),
    ],
    filas: [...filas].reverse().map((f) => {
      const fila = { fecha: f.fecha };
      series.forEach((s, i) => { fila[`s${i}`] = s.valores.get(f.fecha) ?? null; });
      fila.total = series.reduce((t, s) => t + (s.valores.get(f.fecha) || 0), 0);
      return fila;
    }),
  });
  // Clic en una barra: bajar al detalle de esa serie.
  if (nodo.on) {
    nodo.removeAllListeners?.("plotly_click");
    nodo.on("plotly_click", (ev) => {
      const destino = series.find((s) => s.nombre === ev.points?.[0]?.data?.name)?.destino;
      if (destino) irA(destino);
    });
  }

  // Máxima y mínima: valores de la curva de CENACE (cada 30 min). Media: la energía demandada del día
  // (producción − exportación) ÷ 24 h. Pico en naranja, media en tinta y valle en azul; nombre al final de cada línea.
  const demanda = [
    { nombre: "Máxima", color: css("--cat-2"), y: (f) => num(f.demanda_max_mw),
      extra: (f) => (f.hora_demanda_max ? ` a las ${f.hora_demanda_max}` : "") },
    { nombre: "Media", color: css("--tinta"), y: demandaMedia,
      extra: (f) => (num(f.demanda_max_mw) ? ` (${fmt((100 * demandaMedia(f)) / num(f.demanda_max_mw))} % de la máxima)` : "") },
    { nombre: "Mínima", color: css("--cat-1"), y: (f) => num(f.demanda_min_mw),
      extra: (f) => (f.hora_demanda_min ? ` a las ${f.hora_demanda_min}` : "") },
  ];
  const ultimo = [...completa].reverse().find((f) => !f._vacio);
  dibujar("g-demanda", demanda.map((s) => ({
    type: "scatter", mode: "lines+markers", name: s.nombre, x,
    y: completa.map((f) => (f._vacio ? null : s.y(f))),
    customdata: completa.map((f) => (f._vacio ? "" : s.extra(f))),
    line: { color: s.color, width: 2 }, marker: { size: 8, color: s.color, line: { color: css("--superficie"), width: 2 } },
    connectgaps: false, hovertemplate: `${s.nombre}: %{y:,.0f} MW%{customdata}<extra></extra>`,
  })), layoutBase({
    showlegend: true, margin: { ...layoutBase().margin, r: 64 },
    yaxis: { ...layoutBase().yaxis, rangemode: "normal" }, xaxis: { ...layoutBase().xaxis, ...ejeDias(completa.length) },
    ...(() => {
      const b = bandasHuecos(huecos, pxPorDia);
      if (ultimo) b.annotations.push(...demanda.map((s) => ({ xref: "x", x: ultimo.fecha, yref: "y", y: s.y(ultimo),
        xanchor: "left", xshift: 8, showarrow: false, text: s.nombre, font: { color: css("--tinta-2"), size: 11 } })));
      return b;
    })(),
  }), {
    columnas: [
      { clave: "fecha", titulo: "Fecha" },
      { clave: "demanda_max_mw", titulo: "Máxima (MW)", fmt: (v) => fmt(num(v)) },
      { clave: "hora_demanda_max", titulo: "Hora" },
      { clave: "media", titulo: "Media (MW)", fmt: (v) => fmt(v) },
      { clave: "demanda_min_mw", titulo: "Mínima (MW)", fmt: (v) => fmt(num(v)) },
      { clave: "hora_demanda_min", titulo: "Hora" },
    ],
    filas: [...filas].reverse().map((f) => ({ ...f, media: demandaMedia(f) })),
  });

  renderCapacidad(completa, huecos, pxPorDia);

  const diasVacios = completa.filter((f) => f._vacio).length;
  const primero = estado.resumen[0]?.fecha;
  document.getElementById("nota-cobertura").textContent = [
    primero ? `La serie diaria empieza el ${fechaLarga(primero)} y suma un día nuevo cada día.` : "",
    diasVacios ? `El rango tiene ${dias(diasVacios)} sin datos.` : "",
  ].join(" ").trim();
}

// Uso de la capacidad de cada central por día: lo que generó ÷ lo máximo que podía generar (capacidad × 24 h).
function renderCapacidad(completa, huecos, pxPorDia) {
  // Plotly dibuja la primera fila abajo: de menor a mayor capacidad para que Coca Codo quede arriba.
  const centrales = [...estado.capacidad].sort((a, b) => num(a.capacidad_instalada_mw) - num(b.capacidad_instalada_mw));
  const x = completa.map((f) => f.fecha);
  const enRango = new Set(completa.filter((f) => !f._vacio).map((f) => f.fecha));
  const conDetalle = new Set(), mwh = new Map();
  for (const d of estado.detalle) {
    if (!enRango.has(d.fecha)) continue;
    conDetalle.add(d.fecha);
    mwh.set(`${d.fecha}|${d.nombre}`, (mwh.get(`${d.fecha}|${d.nombre}`) || 0) + num(d.mwh));
  }
  // CENACE omite la central que no generó ese día: cuenta como 0. Sin detalle del día, la celda queda vacía.
  const generado = (fecha, nombre) => (conDetalle.has(fecha) ? mwh.get(`${fecha}|${nombre}`) || 0 : null);
  const z = centrales.map((c) => x.map((f) => usoDe(generado(f, c.nombre), c.nombre)));
  const texto = centrales.map((c) => x.map((f) => (generado(f, c.nombre) == null ? ""
    : `${fmtGWh(generado(f, c.nombre))} de ${fmtGWh(maximoDiarioMWh(c.nombre))} GWh posibles`)));
  // Cinco tramos de 20 % de la escala inferno (amarillo, naranja, rojo, morado, casi negro; apta para daltonismo), definidos
  // en styles.css: más uso = más oscuro.
  // YlGnBu no alcanzaba: sus tramos vecinos quedaban a ΔE 14,7 (mínimo 15); inferno los separa 19–20.
  const TRAMOS = [1, 2, 3, 4, 5].map((i) => css(`--uso-${i}`));
  const escala = TRAMOS.flatMap((c, i) => [[i / TRAMOS.length, c], [(i + 1) / TRAMOS.length, c]]);
  // El % va escrito en cada celda cuando cabe (rangos cortos); con rangos largos queda en el tooltip.
  const ancho = (document.getElementById("g-capacidad").clientWidth - 240) / Math.max(x.length, 1);
  dibujar("g-capacidad", [{
    type: "heatmap", x, y: centrales.map((c) => `${c.nombre} · ${fmt(num(c.capacidad_instalada_mw))} MW`), z, customdata: texto,
    zmin: 0, zmax: 100, colorscale: escala, xgap: pxPorDia >= 8 ? 2 : 0, ygap: 2, hoverongaps: false,
    ...(ancho >= 22 ? { texttemplate: "%{z:.0f}", textfont: { size: 10 } } : {}),
    colorbar: { tickvals: [0, 20, 40, 60, 80, 100], ticktext: ["0 %", "20 %", "40 %", "60 %", "80 %", "100 %"],
      thickness: 12, outlinewidth: 0, len: 1, x: 1.01, xpad: 4 },
    hovertemplate: "%{y}<br>%{x|%a %d %b %Y}: %{z:.0f} % de su capacidad<br>%{customdata}<extra></extra>",
  }], layoutBase({
    hovermode: "closest", margin: { l: 56, r: 12, t: 8, b: 40 },
    xaxis: { ...layoutBase().xaxis, ...ejeDias(completa.length) },
    yaxis: { automargin: true, showgrid: false, zeroline: false, ticks: "", linecolor: css("--eje") },
    ...bandasHuecos(huecos, pxPorDia),
  }), {
    columnas: [
      { clave: "fecha", titulo: "Fecha" },
      ...[...centrales].reverse().map((c) => ({ clave: c.nombre, titulo: `${c.nombre} (%)`, fmt: (v) => fmt(v, 0) })),
    ],
    filas: x.filter((f) => conDetalle.has(f)).reverse()
      .map((f) => Object.fromEntries([["fecha", f], ...centrales.map((c) => [c.nombre, usoDe(generado(f, c.nombre), c.nombre)])])),
  });
}

// ---------------------------------------------------------------- vista: consulta por día

function renderDia() {
  const fecha = estado.dia;
  const preliminar = diasPreliminares().includes(fecha);
  const base = preliminar ? estado.tr : estado;
  const r = base.resumen.find((f) => f.fecha === fecha);
  if (!r) return;
  const total = num(r.produccion_total_mwh);

  const aviso = document.getElementById("aviso-dia");
  aviso.hidden = !preliminar;
  if (preliminar) {
    const h = estado.huecos.find((x) => x.desde <= fecha && x.hasta >= fecha);
    aviso.textContent = `Dato preliminar: CENACE no publicó este día en su pestaña diaria. Es la última captura de su tiempo real, hasta las ${r.hasta_hora}: el día está incompleto y no se suma a la serie diaria.` +
      (!h ? "" : +h.dias === 1 ? ` Según su acumulado anual, el día completo sumó ${fmtGWh(num(h.produccion_total_mwh))} GWh.`
        : ` Según su acumulado anual, ${periodoHueco(h)} se sumaron ${fmtGWh(num(h.produccion_total_mwh))} GWh en total.`);
  }
  document.getElementById("tiles-dia").replaceChildren(
    tile(preliminar ? `Producción hasta las ${r.hasta_hora}` : "Producción total", fmtGWh(total), "GWh", fechaLarga(fecha)),
    tile("Hidráulica", pct(num(r.hidraulica_mwh), total), "", `${fmtGWh(num(r.hidraulica_mwh))} GWh`),
    tile("Térmica", pct(num(r.termica_mwh), total), "", `${fmtGWh(num(r.termica_mwh))} GWh`),
    tile("Demanda máxima", fmt(num(r.demanda_max_mw)), "MW", r.hora_demanda_max ? `a las ${r.hora_demanda_max}` : ""),
    tile("Demanda mínima", fmt(num(r.demanda_min_mw)), "MW", r.hora_demanda_min ? `a las ${r.hora_demanda_min}` : ""),
    tile("Intercambio neto", fmtGWh(num(r.importacion_mwh) - num(r.exportacion_mwh)), "GWh",
      `import. ${fmtGWh(num(r.importacion_mwh))} · export. ${fmtGWh(num(r.exportacion_mwh))}`),
  );

  const curva = base.curva.filter((f) => f.fecha === fecha);
  const horas = curva.map((f) => f.hora);
  const capas = [
    { k: "hidraulica_mw", n: "Hidráulica", c: "--serie-hidro" },
    { k: "termica_mw", n: "Térmica", c: "--serie-termica" },
    { k: "renovable_mw", n: "No convencional", c: "--serie-noconv" },
    { k: "importacion_mw", n: "Importación", c: "--serie-import" },
  ];
  const trazas = capas.map((s) => ({
    type: "scatter", mode: "lines", stackgroup: "produccion", name: s.n, x: horas,
    y: curva.map((f) => num(f[s.k])), line: { width: 0.5, color: css("--superficie") },
    fillcolor: css(s.c), hovertemplate: `${s.n}: %{y:,.0f} MW<extra></extra>`,
  }));
  trazas.push({
    type: "scatter", mode: "lines", name: "Exportación", x: horas, y: curva.map((f) => num(f.exportacion_mw)),
    line: { width: 0 }, showlegend: false, hovertemplate: "Exportación: %{y:,.0f} MW<extra></extra>",
  });
  trazas.push({
    type: "scatter", mode: "lines", name: "Demanda nacional", x: horas, y: curva.map((f) => num(f.demanda_nacional_mw)),
    line: { color: css("--tinta"), width: 2 }, hovertemplate: "Demanda nacional: %{y:,.0f} MW<extra></extra>",
  });
  // Eje de 24 horas también en los días preliminares, para que se vea que la curva está incompleta.
  const horasDelDia = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
  dibujar("g-curva", trazas, layoutBase({
    xaxis: { ...layoutBase().xaxis, type: "category", nticks: 12, categoryorder: "array", categoryarray: horasDelDia, range: [-0.5, 47.5] },
  }), {
    columnas: [
      { clave: "hora", titulo: "Hora" },
      ...capas.map((s) => ({ clave: s.k, titulo: `${s.n} (MW)`, fmt: (v) => fmt(num(v)) })),
      { clave: "exportacion_mw", titulo: "Exportación (MW)", fmt: (v) => fmt(num(v)) },
      { clave: "demanda_nacional_mw", titulo: "Demanda (MW)", fmt: (v) => fmt(num(v)) },
    ],
    filas: curva,
  });

  const detalle = base.detalle.filter((f) => f.fecha === fecha);
  const barras = (grupo, id, colorDe) => {
    const filas = detalle.filter((f) => f.grupo === grupo).sort((a, b) => num(a.mwh) - num(b.mwh));
    dibujar(id, [{
      type: "bar", orientation: "h", y: filas.map((f) => f.nombre), x: filas.map((f) => aGWh(num(f.mwh))),
      marker: { color: filas.map((f) => css(colorDe(f.nombre))) },
      text: filas.map((f) => fmtGWh(num(f.mwh))), textposition: "outside", cliponaxis: false,
      customdata: filas.map((f) => (usoDe(num(f.mwh), f.nombre) == null ? "" : ` (${fmt(usoDe(num(f.mwh), f.nombre))} % de su capacidad)`)),
      textfont: { color: css("--tinta-2") }, hovertemplate: "%{y}: %{text} GWh%{customdata}<extra></extra>",
    }], layoutBase({ showlegend: false, hovermode: "closest", margin: { l: 140, r: 56, t: 8, b: 32 },
      xaxis: { ...layoutBase().xaxis, showgrid: true, rangemode: "tozero" }, yaxis: { automargin: true, linecolor: css("--eje") } }), {
      columnas: [{ clave: "nombre", titulo: "Nombre" }, { clave: "mwh", titulo: "GWh", fmt: (v) => fmtGWhTabla(num(v)) }],
      filas: [...filas].reverse(),
    });
  };
  barras("hidraulica", "g-hidro", () => "--serie-hidro");
  barras("termica_y_otras", "g-otras", (n) => (/renovable/i.test(n) ? "--serie-noconv" : "--serie-termica"));

  const csv = ["fecha,hora,hidraulica_mw,termica_mw,renovable_mw,importacion_mw,exportacion_mw,produccion_total_mw,demanda_nacional_mw",
    ...curva.map((f) => [f.fecha, f.hora, f.hidraulica_mw, f.termica_mw, f.renovable_mw, f.importacion_mw,
      f.exportacion_mw, f.produccion_total_mw, f.demanda_nacional_mw].join(","))].join("\n");
  const enlace = document.getElementById("descarga-dia");
  if (enlace.href.startsWith("blob:")) URL.revokeObjectURL(enlace.href);
  enlace.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
  enlace.download = `cenace_curva_${fecha}.csv`;

  const fechas = diasConsulta();
  const i = fechas.indexOf(fecha);
  document.getElementById("dia-anterior").disabled = i <= 0;
  document.getElementById("dia-siguiente").disabled = i >= fechas.length - 1;
}

// ---------------------------------------------------------------- vista: serie mensual

const claveMes = (f) => `${f.anio}-${String(f.mes).padStart(2, "0")}`;
const nombreMes = (clave) => `${MESES_LARGOS[+clave.slice(5) - 1]} de ${clave.slice(0, 4)}`;
const listaMeses = (claves) => {
  const mismoAnio = claves.every((c) => c.slice(0, 4) === claves[0].slice(0, 4));
  const nombres = claves.map((c) => (mismoAnio ? MESES_LARGOS[+c.slice(5) - 1] : nombreMes(c)));
  const texto = nombres.length > 1 ? `${nombres.slice(0, -1).join(", ")} y ${nombres[nombres.length - 1]}` : nombres[0];
  return mismoAnio ? `${texto} de ${claves[0].slice(0, 4)}` : texto;
};
const mesCorto = (clave) => `${MESES[+clave.slice(5) - 1]} ${clave.slice(0, 4)}`;
const restarMeses = (clave, n) => {
  const total = +clave.slice(0, 4) * 12 + (+clave.slice(5) - 1) - n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
};

function renderMensual() {
  const { desde, hasta } = estado.periodo;
  const filas = estado.mensual.filter((f) => claveMes(f) >= desde && claveMes(f) <= hasta);
  const noconv = (f) => ["biogas_gwh", "biomasa_gwh", "eolica_gwh", "fotovoltaica_gwh"].reduce((s, k) => s + (num(f[k]) || 0), 0);
  const x = filas.map((f) => `${f.anio}-${String(f.mes).padStart(2, "0")}-01`);
  const capas = [
    { n: "Hidroeléctrica", c: "--serie-hidro", v: (f) => num(f.hidroelectrica_gwh) },
    { n: "Térmica", c: "--serie-termica", v: (f) => num(f.termica_gwh) },
    { n: "No convencional", c: "--serie-noconv", v: noconv },
  ];
  dibujar("g-mensual", capas.map((s) => ({
    type: "scatter", mode: "lines", stackgroup: "m", name: s.n, x, y: filas.map(s.v),
    line: { width: 0.5, color: css("--superficie") }, fillcolor: css(s.c),
    hovertemplate: `${s.n}: %{y:,.1f} GWh<extra></extra>`,
  })), layoutBase({ xaxis: { ...layoutBase().xaxis, type: "date", hoverformat: "%b %Y" } }), {
    columnas: [
      { clave: "anio", titulo: "Año" }, { clave: "mes", titulo: "Mes", fmt: (v) => MESES[v - 1] },
      { clave: "hidroelectrica_gwh", titulo: "Hidroeléctrica", fmt: (v) => fmt(num(v), 1) },
      { clave: "termica_gwh", titulo: "Térmica", fmt: (v) => fmt(num(v), 1) },
      { clave: "_noconv", titulo: "No convencional", fmt: (_, f) => fmt(noconv(f), 1) },
      { clave: "total_gwh", titulo: "Total", fmt: (v) => fmt(num(v), 1) },
    ],
    filas: [...filas].reverse(),
  });

  // Hasta qué mes hay datos: siempre visible, independiente del filtro.
  const primero = claveMes(estado.mensual[0]), ultimo = claveMes(estado.mensual[estado.mensual.length - 1]);
  const hoy = new Date().toISOString().slice(0, 7);
  const pendientes = [];
  for (let m = restarMeses(hoy, 1); m > ultimo; m = restarMeses(m, 1)) pendientes.unshift(m);
  document.getElementById("aviso-mensual").innerHTML =
    `Datos oficiales disponibles de <strong>${nombreMes(primero)}</strong> a <strong>${nombreMes(ultimo)}</strong>.` +
    (pendientes.length ? ` CENACE todavía no publica ${listaMeses(pendientes)}.` : "");
  document.getElementById("periodo-mensual").textContent =
    `GWh · ${mesCorto(desde)} – ${mesCorto(hasta)}`;

  // Indicadores del período elegido, comparados con el mismo período un año antes.
  const sum = (a, k) => a.reduce((s, f) => s + (num(f[k]) || 0), 0);
  const total = sum(filas, "total_gwh");
  const previas = estado.mensual.filter((f) => claveMes(f) >= restarMeses(desde, 12) && claveMes(f) <= restarMeses(hasta, 12));
  const comparable = previas.length === filas.length && filas.length > 0;
  const variacion = comparable ? (100 * (total - sum(previas, "total_gwh"))) / sum(previas, "total_gwh") : null;
  document.getElementById("tiles-mensual").replaceChildren(
    tile("Producción del período", fmt(total, 0), "GWh",
      `${mesCorto(desde)} – ${mesCorto(hasta)} · ${filas.length} ${filas.length === 1 ? "mes" : "meses"}`),
    tile("Hidroeléctrica", pct(sum(filas, "hidroelectrica_gwh"), total), "", `${fmt(sum(filas, "hidroelectrica_gwh"), 0)} GWh`),
    tile("Térmica", pct(sum(filas, "termica_gwh"), total), "", `${fmt(sum(filas, "termica_gwh"), 0)} GWh`),
    tile("No convencional", pct(filas.reduce((s, f) => s + noconv(f), 0), total), "",
      `${fmt(filas.reduce((s, f) => s + noconv(f), 0), 0)} GWh`),
    tile("Variación interanual", variacion == null ? "—" : `${variacion >= 0 ? "+" : ""}${fmt(variacion, 1)} %`, "",
      comparable ? `vs ${mesCorto(restarMeses(desde, 12))} – ${mesCorto(restarMeses(hasta, 12))}` : "sin período previo comparable"),
  );

  // Producción anual oficial; los años con menos de 12 meses publicados se marcan como parciales.
  const mesesPorAnio = {};
  for (const f of estado.mensual) (mesesPorAnio[f.anio] ||= []).push(+f.mes);
  const anual = estado.anual.filter((f) => f.anio >= desde.slice(0, 4) && f.anio <= hasta.slice(0, 4));
  const parcial = (anio) => (mesesPorAnio[anio]?.length ?? 0) < 12;
  const rotulo = (anio) => `${MESES[Math.min(...mesesPorAnio[anio]) - 1]}–${MESES[Math.max(...mesesPorAnio[anio]) - 1]}`;
  dibujar("g-anual", [{
    type: "bar", name: "Producción", x: anual.map((f) => f.anio), y: anual.map((f) => num(f.produccion_gwh)),
    marker: { color: anual.map((f) => (parcial(f.anio) ? css("--eje") : css("--tinta-2"))) },
    text: anual.map((f) => (parcial(f.anio) && mesesPorAnio[f.anio] ? `${rotulo(f.anio)} (parcial)` : "")),
    textposition: "outside", cliponaxis: false, textfont: { color: css("--tinta-2"), size: 11 },
    customdata: anual.map((f) => (parcial(f.anio) && mesesPorAnio[f.anio] ? ` (${rotulo(f.anio)}, parcial)` : "")),
    hovertemplate: "%{x}%{customdata}: %{y:,.0f} GWh<extra></extra>",
  }], layoutBase({ showlegend: false, hovermode: "closest", margin: { l: 56, r: 12, t: 24, b: 40 },
    xaxis: { ...layoutBase().xaxis, type: "category" } }), {
    columnas: [
      { clave: "anio", titulo: "Año" },
      { clave: "produccion_gwh", titulo: "Producción (GWh)", fmt: (v) => fmt(num(v), 0) },
      { clave: "demanda_interna_gwh", titulo: "Demanda interna (GWh)", fmt: (v) => fmt(num(v), 0) },
      { clave: "exportacion_gwh", titulo: "Exportación (GWh)", fmt: (v) => fmt(num(v), 1) },
    ],
    filas: [...anual].reverse(),
  });

  renderIntercambio();
}

// Importación y exportación: acumulado de cada mes que el robot captura desde oct-2026.
// No depende del filtro de período porque la serie oficial termina antes.
function renderIntercambio() {
  const ops = estado.operativo;
  const parcial = (f) => f.completo !== "si";
  const esCalculado = (f) => Boolean(f.origen);
  const ult = ops[ops.length - 1];
  let nota = "El robot todavía no ha capturado ningún mes.";
  if (ult) {
    const neto = num(ult.importacion_mwh) - num(ult.exportacion_mwh);
    const mes = MESES_LARGOS[ult.mes - 1];
    nota = `${mes[0].toUpperCase()}${mes.slice(1)} de ${ult.anio}` +
      (parcial(ult) ? `, acumulado hasta el día ${ult.hasta_dia}` : "") +
      `: importación ${fmtGWh(num(ult.importacion_mwh))} GWh, exportación ${fmtGWh(num(ult.exportacion_mwh))} GWh ` +
      (Math.abs(neto) < 5 ? "(saldo prácticamente nulo). "
        : `(saldo ${neto >= 0 ? "importador" : "exportador"} de ${fmtGWh(Math.abs(neto))} GWh). `) +
      "Serie desde octubre de 2026; las barras claras son meses todavía en curso.";
    const calculados = ops.filter(esCalculado);
    if (calculados.length) {
      nota += ` El cierre de ${calculados.map((f) => `${MESES_LARGOS[f.mes - 1]} de ${f.anio}`).join(", ")} se calculó con el acumulado anual de CENACE, porque su pestaña mensual saltó al mes siguiente sin mostrar el mes completo.`;
    }
  }
  document.getElementById("nota-intercambio").textContent = nota;

  const serie = (nombre, clave, color) => ({
    type: "bar", name: nombre, x: ops.map((f) => `${MESES[f.mes - 1]} ${f.anio}`), y: ops.map((f) => aGWh(num(f[clave]))),
    marker: { color: css(color), opacity: ops.map((f) => (parcial(f) ? 0.55 : 1)), line: { color: css("--superficie"), width: 1.5 } },
    customdata: ops.map((f) => [fmtGWh(num(f[clave])),
      parcial(f) ? ` (hasta el día ${f.hasta_dia})` : esCalculado(f) ? " (cierre calculado)" : ""]),
    hovertemplate: `${nombre}: %{customdata[0]} GWh%{customdata[1]}<extra></extra>`,
    text: ops.length <= 12 ? ops.map((f) => fmtGWh(num(f[clave]))) : undefined,
    textposition: "outside", cliponaxis: false, textfont: { color: css("--tinta-2") },
  });
  dibujar("g-intercambio", ops.length ? [
    serie("Importación", "importacion_mwh", "--serie-import"),
    serie("Exportación", "exportacion_mwh", "--serie-export"),
  ] : [], layoutBase({ barmode: "group", margin: { l: 56, r: 12, t: 32, b: 40 }, xaxis: { ...layoutBase().xaxis, type: "category" } }), {
    columnas: [
      { clave: "anio", titulo: "Año" }, { clave: "mes", titulo: "Mes", fmt: (v) => MESES[v - 1] },
      { clave: "hasta_dia", titulo: "Hasta el día", fmt: (v, f) => (parcial(f) ? v : `${v} (mes completo${esCalculado(f) ? ", calculado" : ""})`) },
      { clave: "importacion_mwh", titulo: "Importación (GWh)", fmt: (v) => fmtGWhTabla(num(v)) },
      { clave: "exportacion_mwh", titulo: "Exportación (GWh)", fmt: (v) => fmtGWhTabla(num(v)) },
      { clave: "_neto", titulo: "Neto (GWh)", fmt: (_, f) => fmtGWhTabla(num(f.importacion_mwh) - num(f.exportacion_mwh)) },
    ],
    filas: [...ops].reverse(),
  });
}

// ---------------------------------------------------------------- vista: alerta temprana

// Años de racionamientos y apagones; los demás años anteriores al actual son la referencia normal.
const ANIOS_CRISIS = ["2023", "2024"];
// Cota mínima operativa de Mazar: en 2023 se sostuvo justo encima (racionamientos) y en 2024 se
// perforó durante 67 días (apagones). A menos de 3 m de ella el nivel se considera crítico.
const LIMITE_MAZAR = 2115;
const MARGEN_CRITICO = 3;
const ESTADOS = {
  normal: { texto: "Normal", icono: "✓" },
  vigilancia: { texto: "Vigilancia", icono: "!" },
  alerta: { texto: "Alerta", icono: "✕" },
};

const sumarDias = (iso, n) => { const d = aFecha(iso); d.setUTCDate(d.getUTCDate() + n); return isoDe(d); };
const esBisiesto = (a) => (a % 4 === 0 && a % 100 !== 0) || a % 400 === 0;
// El mismo día y mes en otro año (el 29 de febrero cae al 28 en años no bisiestos).
const mismaFecha = (iso, anio) => `${anio}-${iso.slice(5) === "02-29" && !esBisiesto(+anio) ? "02-28" : iso.slice(5)}`;
const fechaCorta = (iso) => new Intl.DateTimeFormat("es-EC", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(aFecha(iso));

function mediaVentana(porFecha, fin, dias, col) {
  const valores = [];
  for (let i = 0; i < dias; i++) {
    const v = num(porFecha.get(sumarDias(fin, -i))?.[col]);
    if (v != null) valores.push(v);
  }
  return valores.length >= dias / 2 ? valores.reduce((a, b) => a + b, 0) / valores.length : null;
}

// Compara un valor con la misma fecha en años de crisis y normales. Solo hay vigilancia o alerta si
// el valor es claramente peor que todos los años normales (más allá de la holgura); es alerta si
// además es igual o peor que algún año de crisis. `seguro` es un valor que nunca alarma (embalse casi lleno).
function clasificar(valor, refs, { mayorEsMejor = true, holgura = 0, relativa = false, seguro = null } = {}) {
  const crisis = refs.filter((r) => ANIOS_CRISIS.includes(r.anio) && r.valor != null).map((r) => r.valor);
  const normales = refs.filter((r) => !ANIOS_CRISIS.includes(r.anio) && r.valor != null).map((r) => r.valor);
  if (valor == null || !crisis.length || !normales.length) return null;
  if (seguro != null && (mayorEsMejor ? valor >= seguro : valor <= seguro)) return "normal";
  const s = mayorEsMejor ? 1 : -1; // se evalúa como "más alto es mejor"
  const peorNormal = mayorEsMejor ? Math.min(...normales) : Math.max(...normales);
  const umbral = peorNormal - s * (relativa ? Math.abs(peorNormal) * holgura : holgura);
  if (s * valor >= s * umbral) return "normal";
  const mejorCrisis = mayorEsMejor ? Math.max(...crisis) : Math.min(...crisis);
  return s * valor <= s * mejorCrisis ? "alerta" : "vigilancia";
}
// Calibración (ver la metodología en la página): cota con 1 m de holgura y sin alarma a menos de 5 m
// del máximo histórico; caudales con 10 % de holgura; térmica con 1 punto porcentual.
const REGLA_COTA = { holgura: 1 };
const REGLA_CAUDAL = { holgura: 0.1, relativa: true };
const REGLA_TERMICA = { mayorEsMejor: false, holgura: 0.01 };
// Caudal de la cuenca del río Paute (Mazar más la cuenca intermedia hasta Amaluza): umbrales fijos,
// criterio del usuario (bajo 50 m³/s es un problema). No se compara con otros años: noviembre de 2020,
// un año "normal", fue más seco que 2026 y hacía parecer normal un caudal bajo.
const UMBRAL_CAUDAL_PAUTE = { alerta: 50, vigilancia: 60 };
// Media de 7 días, la misma del gráfico (decisión del usuario, 3-dic-2026: a fines de nov-2026 la media
// de 14 días quedó en 50,8 con el caudal diario bajo 50). Frente a 14 días avisa igual antes de las
// crisis de 2023 y sep-2024, pero suma 7 días de combinación en mar-2020 y se apaga con lluvias cortas.
const VENTANA_CUENCA = 7;
// Combinación de riesgo: cuenca bajo 50 con Mazar a menos de 20 m del límite (bajo 2.135). Con datos de
// 2020–2026 (media de 7 días) no se dio nunca en 2021 ni 2025 y solo 7 días en 2020; sí en dic-2022/ene-2023
// (Mazar bajó a 2.119,6), en 2023 y en 2024, y avisó 21 días (2023) y 15 días (sep-2024) antes de que
// Mazar bajara de 2.118. Una cota más alta (2.140) agrega alarmas en años sin crisis; una más baja avisa
// más tarde.
const MARGEN_COMBINADO = 20;

const promedio = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const difTexto = (d, ref, unidad, dec = 1) => `${fmt(Math.abs(d), dec)} ${unidad} ${d >= 0 ? "sobre" : "bajo"} ${ref}`;

function tileEstado(ind) {
  const e = ESTADOS[ind.estado];
  const nodo = tile(ind.titulo, ind.valor, ind.unidad, ind.detalle);
  nodo.classList.add("estado");
  if (ind.racha) nodo.querySelector(".valor").after(el("div", { class: "racha" }, ind.racha));
  if (ind.combinada) {
    nodo.append(el("div", { class: "combinada" },
      `Combinación de riesgo: cuenca bajo ${fmt(UMBRAL_CAUDAL_PAUTE.alerta)} con Mazar bajo ${fmt(LIMITE_MAZAR + MARGEN_COMBINADO)} msnm`));
  }
  if (e) {
    nodo.classList.add(ind.estado);
    nodo.append(el("div", { class: "estado-etiqueta" },
      el("span", { class: `insignia ${ind.estado}`, "aria-hidden": "true" }, e.icono), e.texto));
  } else {
    nodo.append(el("div", { class: "estado-etiqueta" }, "Sin datos suficientes"));
  }
  nodo.append(el("div", { class: "detalle" }, ind.fecha ? `Dato al ${fechaCorta(ind.fecha)}` : ""));
  return nodo;
}

// Con menos de 7 días, el mes en curso es poco representativo: se usa el mes anterior.
function mesTermica() {
  const ops = estado.operativo;
  const ultimo = ops[ops.length - 1];
  return ultimo && +ultimo.hasta_dia < 7 && ops.length > 1 ? ops[ops.length - 2] : ultimo;
}

function indicadoresAlerta() {
  const hidro = estado.hidro;
  const porFecha = new Map(hidro.map((f) => [f.fecha, f]));
  const ultimaCon = (col) => [...hidro].reverse().find((f) => num(f[col]) != null)?.fecha;
  const anios = [...new Set(hidro.map((f) => f.fecha.slice(0, 4)))];
  const refsDe = (fecha, valorEn) => anios.filter((a) => a < fecha.slice(0, 4))
    .map((a) => ({ anio: a, valor: valorEn(mismaFecha(fecha, a)) }));
  const normalesDe = (refs) => promedio(refs.filter((r) => !ANIOS_CRISIS.includes(r.anio) && r.valor != null).map((r) => r.valor));
  const de = (refs, anio) => refs.find((r) => r.anio === anio)?.valor;
  const out = {};

  // 1. Nivel de Mazar
  const fC = ultimaCon("mazar_cota_msnm");
  if (fC) {
    const v = num(porFecha.get(fC).mazar_cota_msnm);
    const refs = refsDe(fC, (d) => num(porFecha.get(d)?.mazar_cota_msnm));
    const parecido = refs.filter((r) => r.valor != null).sort((a, b) => Math.abs(a.valor - v) - Math.abs(b.valor - v))[0];
    const maxHistorico = Math.max(...hidro.map((f) => num(f.mazar_cota_msnm)).filter((x) => x != null));
    const margen = v - LIMITE_MAZAR;
    out.cota = {
      titulo: "Nivel de Mazar", valor: fmt(v, 1), unidad: "msnm", fecha: fC, parecido, margen,
      // Cerca del límite operativo es alerta sin importar la fecha; si no, se compara con otros años.
      estado: margen <= MARGEN_CRITICO ? "alerta" : clasificar(v, refs, { ...REGLA_COTA, seguro: maxHistorico - 5 }),
      detalle: [margen >= 0 ? `${fmt(margen, 1)} m sobre el límite de ${fmt(LIMITE_MAZAR)}` : `${fmt(-margen, 1)} m bajo el límite de ${fmt(LIMITE_MAZAR)}`,
        de(refs, "2024") != null ? difTexto(v - de(refs, "2024"), "2024", "m") : "",
        normalesDe(refs) != null ? difTexto(v - normalesDe(refs), "años normales", "m") : ""].filter(Boolean).join(" · "),
    };

    // 3. Días hasta el límite operativo, al ritmo de descenso de los últimos 14 y 30 días. Se usa el
    // más rápido de los dos para no perder una caída sostenida por unos días de pausa.
    const ritmo = (dias) => {
      const antes = num(porFecha.get(sumarDias(fC, -dias))?.mazar_cota_msnm);
      if (antes == null) return null;
      const delta = v - antes;
      return { dias, delta, hasta: margen <= 0 ? 0 : delta < 0 ? margen / (-delta / dias) : Infinity };
    };
    const ritmos = [ritmo(14), ritmo(30)].filter(Boolean);
    if (ritmos.length) {
      const peor = ritmos.reduce((a, b) => (b.hasta < a.hasta ? b : a));
      const est = peor.hasta < 30 ? "alerta" : peor.hasta < 90 ? "vigilancia" : "normal";
      const textoDias = (h) => (h === Infinity ? "se mantiene o sube" : h > 365 ? "más de un año" : h === 0 ? "ya está bajo el límite" : `unos ${fmt(h)} días`);
      out.tendencia = {
        titulo: `Días hasta ${fmt(LIMITE_MAZAR)} msnm`, fecha: fC, estado: est,
        valor: peor.hasta === Infinity ? "—" : peor.hasta > 365 ? "> 365" : fmt(peor.hasta), unidad: peor.hasta === Infinity ? "" : "días",
        detalle: ritmos.map((r) => `Al ritmo de ${r.dias} días (${r.delta >= 0 ? "+" : "−"}${fmt(Math.abs(r.delta), 1)} m): ${textoDias(r.hasta)}`).join(" · "),
      };
    }
  }

  // 2 y 4. Caudales: la cuenca del Paute (media de 7 días) contra umbrales fijos; el Coca (media de
  // 14 días) frente a la misma ventana de otros años.
  const caudal = (col, titulo, umbral = null, ventana = 14) => {
    const f = ultimaCon(col);
    if (!f) return null;
    const v = mediaVentana(porFecha, f, ventana, col);
    const refs = refsDe(f, (d) => mediaVentana(porFecha, d, ventana, col));
    // Si hay un solo año normal de referencia se nombra ese año, no "años normales".
    const normales = refs.filter((r) => !ANIOS_CRISIS.includes(r.anio) && r.valor != null);
    const etiquetaNormal = normales.length === 1 ? normales[0].anio : "años normales";
    const recientes = mediaVentana(porFecha, f, 3, col);
    const estadoUmbral = (x) => (x == null ? null : x < umbral.alerta ? "alerta" : x < umbral.vigilancia ? "vigilancia" : "normal");
    return {
      titulo, valor: fmt(v), unidad: "m³/s", fecha: f,
      estado: umbral ? estadoUmbral(v) : clasificar(v, refs, REGLA_CAUDAL),
      detalle: [umbral ? `Alerta bajo ${fmt(umbral.alerta)}, vigilancia bajo ${fmt(umbral.vigilancia)}` : "",
        de(refs, "2024") != null ? `2024: ${fmt(de(refs, "2024"))}` : "",
        normales.length ? `${etiquetaNormal}: ${fmt(normalesDe(refs))}` : ""].filter(Boolean).join(" · ") +
        ` (media de ${ventana} días)${recientes != null ? ` · últimos 3 días: ${fmt(recientes)}` : ""}`,
    };
  };
  out.caudal = caudal("paute_caudal_m3s", "Caudal de la cuenca del Paute", UMBRAL_CAUDAL_PAUTE, VENTANA_CUENCA);
  if (out.caudal) {
    // Días seguidos con la media de la cuenca bajo un umbral, hacia atrás desde la última fecha.
    const seguidos = (umbral) => {
      let n = 0;
      for (let d = out.caudal.fecha; ; d = sumarDias(d, -1)) {
        const v = mediaVentana(porFecha, d, VENTANA_CUENCA, "paute_caudal_m3s");
        if (v == null || v >= umbral) return n;
        n++;
      }
    };
    const U = UMBRAL_CAUDAL_PAUTE;
    const bajoAlerta = seguidos(U.alerta);
    const bajoVigilancia = bajoAlerta ? 0 : seguidos(U.vigilancia);
    const dias = (n) => `${fmt(n)} ${n === 1 ? "día" : "días seguidos"}`;
    out.caudal.racha = bajoAlerta ? `${dias(bajoAlerta)} bajo ${fmt(U.alerta)}`
      : bajoVigilancia ? `${dias(bajoVigilancia)} bajo ${fmt(U.vigilancia)}` : `Sobre ${fmt(U.vigilancia)}`;
    const cotaMazar = fC ? num(porFecha.get(fC).mazar_cota_msnm) : null;
    out.caudal.combinada = bajoAlerta > 0 && cotaMazar != null && cotaMazar < LIMITE_MAZAR + MARGEN_COMBINADO;
  }
  out.coca = caudal("coca_caudal_m3s", "Caudal del río Coca");

  // 5. Dependencia térmica del mes frente al mismo mes de otros años.
  const op = mesTermica();
  if (op) {
    const v = num(op.termica_mwh) / num(op.produccion_total_mwh);
    const refs = anios.filter((a) => a < op.anio).map((a) => {
      const m = estado.mensual.find((x) => x.anio === a && +x.mes === +op.mes);
      return { anio: a, valor: m ? num(m.termica_gwh) / num(m.total_gwh) : null };
    });
    const normales = refs.filter((r) => !ANIOS_CRISIS.includes(r.anio) && r.valor != null).map((r) => r.valor);
    // Es contexto: muestra la respuesta del sistema (quemar más térmica), no el riesgo hídrico en
    // sí, y en 2026 también refleja más capacidad térmica y la decisión de ahorrar agua.
    out.termica = {
      titulo: "Dependencia térmica (contexto)", contexto: true, valor: fmt(100 * v, 1), unidad: "%",
      fecha: `${op.anio}-${String(op.mes).padStart(2, "0")}-${String(op.hasta_dia).padStart(2, "0")}`,
      estado: clasificar(v, refs, REGLA_TERMICA),
      detalle: [...ANIOS_CRISIS.filter((a) => de(refs, a) != null).map((a) => `${MESES[op.mes - 1]} ${a}: ${fmt(100 * de(refs, a))} %`),
        normales.length ? `años normales: ${fmt(100 * Math.min(...normales))}–${fmt(100 * Math.max(...normales))} %` : ""].filter(Boolean).join(" · "),
    };
  }
  return out;
}

function renderAlerta() {
  if (!estado.hidro.length) {
    document.getElementById("estado-general").replaceChildren(el("p", {}, "No hay datos de hidrología todavía."));
    return;
  }
  const ind = indicadoresAlerta();
  const lista = [ind.cota, ind.tendencia, ind.caudal, ind.coca, ind.termica].filter(Boolean);
  // El estado general sale solo de los indicadores de agua; la térmica es contexto.
  const hidricos = lista.filter((i) => !i.contexto);
  const cuenta = (e) => hidricos.filter((i) => i.estado === e).length;
  const general = ind.cota?.estado === "alerta" || ind.caudal?.combinada || cuenta("alerta") >= 2 ? "alerta"
    : cuenta("alerta") >= 1 || cuenta("vigilancia") >= 2 ? "vigilancia" : "normal";
  const partes = [["alerta", "en alerta", "en alerta"], ["vigilancia", "en vigilancia", "en vigilancia"], ["normal", "normal", "normales"]]
    .filter(([e]) => cuenta(e)).map(([e, uno, varios]) => `${cuenta(e)} ${cuenta(e) === 1 ? uno : varios}`);
  const parecido = ind.cota?.parecido;
  const margen = ind.cota?.margen;
  document.getElementById("estado-general").className = `estado-general ${general}`;
  document.getElementById("estado-general").replaceChildren(
    el("span", { class: `insignia ${general}`, "aria-hidden": "true" }, ESTADOS[general].icono),
    el("div", {},
      el("h2", {}, `Estado general: ${ESTADOS[general].texto}`),
      el("p", {}, (margen != null ? `Mazar está ${fmt(Math.abs(margen), 1)} m ${margen >= 0 ? "sobre" : "bajo"} su límite operativo de ${fmt(LIMITE_MAZAR)} msnm. ` : "") +
        `De ${hidricos.length} indicadores de agua: ${partes.join(", ")}.` +
        (ind.caudal?.combinada ? ` La cuenca del Paute está bajo ${fmt(UMBRAL_CAUDAL_PAUTE.alerta)} m³/s con Mazar bajo ${fmt(LIMITE_MAZAR + MARGEN_COMBINADO)} msnm, la combinación que antecedió a las crisis de 2023 y 2024.` : "") +
        (parecido ? ` En esta fecha, la cota se parece más a la de ${parecido.anio} (${fmt(parecido.valor, 1)} msnm).` : ""))),
  );
  document.getElementById("tiles-alerta").replaceChildren(...lista.map(tileEstado));

  // Gráficos por día del año: cada año es una línea; crisis en color, actual en tinta, el resto en gris.
  const hidro = estado.hidro;
  const porFecha = new Map(hidro.map((f) => [f.fecha, f]));
  const actual = hidro[hidro.length - 1].fecha.slice(0, 4);
  const estilo = (a) => (a === actual ? { color: css("--tinta"), width: 3, rango: 1 }
    : a === "2024" ? { color: css("--cat-2"), width: 2, rango: 2 }
    : a === "2023" ? { color: css("--cat-7"), width: 2, rango: 3 }
    : { color: css("--otras"), width: 1.2, rango: 10 });
  const ejeAnio = { ...layoutBase().xaxis, type: "date", tickformat: "%b", hoverformat: "%d %b", range: ["2000-01-01", "2000-12-31"], dtick: "M1" };
  const porAnio = (col, valor) => [...new Set(hidro.filter((f) => num(f[col]) != null).map((f) => f.fecha.slice(0, 4)))]
    .sort((a, b) => estilo(b).rango - estilo(a).rango)
    .map((a) => {
      const filas = hidro.filter((f) => f.fecha.startsWith(a) && num(f[col]) != null);
      const s = estilo(a);
      return {
        type: "scatter", mode: "lines", name: a, legendrank: s.rango, x: filas.map((f) => `2000-${f.fecha.slice(5)}`),
        y: filas.map(valor), line: { color: s.color, width: s.width }, connectgaps: false,
      };
    });
  const tablaReciente = (cols) => {
    const ultima = hidro[hidro.length - 1].fecha;
    const filas = [];
    for (let i = 0; i < 30; i++) filas.push(porFecha.get(sumarDias(ultima, -i)) || { fecha: sumarDias(ultima, -i) });
    return { columnas: [{ clave: "fecha", titulo: "Fecha" }, ...cols], filas };
  };

  const cota = porAnio("mazar_cota_msnm", (f) => num(f.mazar_cota_msnm));
  cota.forEach((t) => { t.hovertemplate = `${t.name}: %{y:,.1f} msnm<extra></extra>`; });
  dibujar("g-cota", cota, layoutBase({
    xaxis: ejeAnio, yaxis: { ...layoutBase().yaxis, rangemode: "normal", tickformat: ",~r" },
    // Franja crítica (límite + 3 m) y línea del límite operativo.
    shapes: [
      { type: "rect", xref: "paper", x0: 0, x1: 1, y0: LIMITE_MAZAR, y1: LIMITE_MAZAR + MARGEN_CRITICO, fillcolor: css("--estado-alerta"), opacity: 0.1, line: { width: 0 }, layer: "below" },
      { type: "line", xref: "paper", x0: 0, x1: 1, y0: LIMITE_MAZAR, y1: LIMITE_MAZAR, line: { color: css("--estado-alerta"), width: 1.5 } },
    ],
    annotations: [{ xref: "paper", x: 0.01, y: LIMITE_MAZAR, yanchor: "top", xanchor: "left", showarrow: false,
      text: `Límite operativo: ${fmt(LIMITE_MAZAR)} msnm`, font: { color: css("--tinta-2"), size: 11 } }],
  }), tablaReciente([
    { clave: "mazar_cota_msnm", titulo: `Cota ${actual} (msnm)`, fmt: (v) => fmt(num(v), 2) },
    ...ANIOS_CRISIS.map((a) => ({ clave: `_${a}`, titulo: `Misma fecha ${a}`, fmt: (_, f) => fmt(num(porFecha.get(mismaFecha(f.fecha, a))?.mazar_cota_msnm), 2) })),
  ]));

  const media7 = (col) => (f) => mediaVentana(porFecha, f.fecha, 7, col);
  const caudal = porAnio("paute_caudal_m3s", media7("paute_caudal_m3s"));
  caudal.forEach((t) => { t.hovertemplate = `${t.name}: %{y:,.0f} m³/s<extra></extra>`; });
  // Umbrales de alerta y vigilancia como trazas (en eje logarítmico es más seguro que shapes).
  const lineaUmbral = (y, color, dash, texto) => ({
    type: "scatter", mode: "lines", x: ["2000-01-01", "2000-12-31"], y: [y, y], showlegend: false, hoverinfo: "skip",
    line: { color, width: 1.5, dash }, name: texto,
  });
  const U = UMBRAL_CAUDAL_PAUTE;
  caudal.unshift(lineaUmbral(U.vigilancia, css("--estado-vigilancia"), "dash"), lineaUmbral(U.alerta, css("--estado-alerta"), "solid"));
  dibujar("g-caudal", caudal, layoutBase({
    xaxis: ejeAnio, yaxis: { ...layoutBase().yaxis, type: "log", tickvals: [10, 20, 30, 50, 60, 100, 200, 500], rangemode: "normal" },
    // En ejes logarítmicos, la posición y de las anotaciones va en log10.
    annotations: [{ xref: "paper", x: 0.01, y: Math.log10(U.alerta), yanchor: "top", xanchor: "left", showarrow: false,
      text: `Alerta: ${fmt(U.alerta)} m³/s`, font: { color: css("--tinta-2"), size: 11 } }],
  }), tablaReciente([
    { clave: "paute_caudal_m3s", titulo: `Cuenca ${actual} (m³/s)`, fmt: (v) => fmt(num(v), 1) },
    { clave: "mazar_caudal_m3s", titulo: `Entrada a Mazar ${actual}`, fmt: (v) => fmt(num(v), 1) },
    ...ANIOS_CRISIS.map((a) => ({ clave: `_${a}`, titulo: `Cuenca, misma fecha ${a}`, fmt: (_, f) => fmt(num(porFecha.get(mismaFecha(f.fecha, a))?.paute_caudal_m3s), 1) })),
  ]));

  const coca = porAnio("coca_caudal_m3s", media7("coca_caudal_m3s"));
  coca.forEach((t) => { t.hovertemplate = `${t.name}: %{y:,.0f} m³/s<extra></extra>`; });
  dibujar("g-coca", coca, layoutBase({ xaxis: ejeAnio, yaxis: { ...layoutBase().yaxis, rangemode: "tozero" } }), tablaReciente([
    { clave: "coca_caudal_m3s", titulo: `Río Coca ${actual} (m³/s)`, fmt: (v) => fmt(num(v), 1) },
    { clave: "_2024", titulo: "Misma fecha 2024", fmt: (_, f) => fmt(num(porFecha.get(mismaFecha(f.fecha, "2024"))?.coca_caudal_m3s), 1) },
  ]));

  // Participación térmica mensual oficial + mes en curso; franja de la crisis 2023–2024.
  const meses = estado.mensual.filter((m) => +m.anio >= 2019);
  const ops = estado.operativo;
  const textoMes = (o) => `${MESES[o.mes - 1]} ${o.anio}${o.completo === "si" ? "" : ` (al día ${o.hasta_dia})`}`;
  const trazasTermica = [{
    type: "scatter", mode: "lines", name: "Mensual oficial", x: meses.map((m) => `${claveMes(m)}-01`),
    y: meses.map((m) => (100 * num(m.termica_gwh)) / num(m.total_gwh)), line: { color: css("--serie-termica"), width: 2 },
    hovertemplate: "%{x|%b %Y}: %{y:,.1f} %<extra></extra>",
  }];
  if (ops.length) {
    // Meses capturados por el robot (la serie oficial llega con varios meses de rezago).
    trazasTermica.push({
      type: "scatter", mode: "markers+text", name: "Robot (desde oct-2026)", x: ops.map((o) => `${o.anio}-${String(o.mes).padStart(2, "0")}-01`),
      y: ops.map((o) => (100 * num(o.termica_mwh)) / num(o.produccion_total_mwh)),
      marker: { size: 10, color: css("--tinta"), line: { color: css("--superficie"), width: 2 } },
      text: ops.map((o, i) => (i === ops.length - 1 ? textoMes(o) : "")), textposition: "top left", textfont: { color: css("--tinta-2"), size: 11 },
      customdata: ops.map(textoMes), hovertemplate: "%{customdata}: %{y:,.1f} %<extra></extra>",
    });
  }
  dibujar("g-termica", trazasTermica, layoutBase({
    hovermode: "closest", xaxis: { ...layoutBase().xaxis, type: "date", tickformat: "%Y", dtick: "M12" },
    yaxis: { ...layoutBase().yaxis, ticksuffix: " %" },
    shapes: [{ type: "rect", xref: "x", yref: "paper", x0: "2023-09-15", x1: "2024-12-31", y0: 0, y1: 1, fillcolor: css("--otras"), opacity: 0.25, line: { width: 0 }, layer: "below" }],
    annotations: [{ xref: "x", yref: "paper", x: "2024-05-01", y: 1, yanchor: "bottom", showarrow: false, text: "Crisis 2023–2024", font: { color: css("--tinta-2"), size: 11 } }],
  }), {
    columnas: [{ clave: "anio", titulo: "Año" }, { clave: "mes", titulo: "Mes", fmt: (v) => MESES[v - 1] },
      { clave: "_t", titulo: "Térmica (%)", fmt: (_, m) => fmt((100 * num(m.termica_gwh)) / num(m.total_gwh), 1) }],
    filas: [...meses].reverse(),
  });
}

// ---------------------------------------------------------------- vista: datos

function renderDatos() {
  const cont = document.getElementById("tabla-resumen");
  cont.replaceChildren(construirTabla({
    columnas: [
      { clave: "fecha", titulo: "Fecha" },
      { clave: "produccion_total_mwh", titulo: "Producción (MWh)", fmt: (v) => fmt(num(v)) },
      { clave: "hidraulica_mwh", titulo: "Hidráulica", fmt: (v) => fmt(num(v)) },
      { clave: "termica_mwh", titulo: "Térmica", fmt: (v) => fmt(num(v)) },
      { clave: "no_convencional_mwh", titulo: "No conv.", fmt: (v) => fmt(num(v)) },
      { clave: "importacion_mwh", titulo: "Import.", fmt: (v) => fmt(num(v)) },
      { clave: "exportacion_mwh", titulo: "Export.", fmt: (v) => fmt(num(v)) },
      { clave: "demanda_max_mw", titulo: "Dem. máx. (MW)", fmt: (v) => fmt(num(v)) },
    ],
    filas: [...estado.resumen].reverse(),
  }).firstChild);
}

// ---------------------------------------------------------------- controles

function render() {
  if (estado.vista === "diario") renderDiario();
  else if (estado.vista === "dia") renderDia();
  else if (estado.vista === "mensual") renderMensual();
  else if (estado.vista === "alerta") renderAlerta();
  else renderDatos();
}

function fijarRango(dias) {
  const fechas = estado.resumen.map((f) => f.fecha);
  if (!fechas.length) return;
  const hasta = fechas[fechas.length - 1];
  let desde = fechas[0];
  if (dias !== "todo") {
    const d = aFecha(hasta); d.setUTCDate(d.getUTCDate() - (+dias - 1));
    desde = isoDe(d) > fechas[0] ? isoDe(d) : fechas[0];
  }
  estado.rango = { desde, hasta };
  document.getElementById("desde").value = desde;
  document.getElementById("hasta").value = hasta;
  document.querySelectorAll("#presets-diario button").forEach((b) => b.classList.toggle("activo", b.dataset.rango === String(dias)));
}

function iniciarControles() {
  document.querySelectorAll(".pestanas button").forEach((b) => b.addEventListener("click", () => {
    estado.vista = b.dataset.vista;
    document.querySelectorAll(".pestanas button").forEach((x) => {
      x.classList.toggle("activa", x === b); x.setAttribute("aria-selected", x === b);
    });
    document.querySelectorAll(".vista").forEach((v) => v.classList.toggle("activa", v.id === `vista-${estado.vista}`));
    history.replaceState(null, "", `#${estado.vista}`);
    render();
  }));

  document.querySelectorAll("#presets-diario button").forEach((b) => b.addEventListener("click", () => { fijarRango(b.dataset.rango); render(); }));
  for (const id of ["desde", "hasta"]) {
    document.getElementById(id).addEventListener("change", (e) => {
      if (!e.target.value) return;
      estado.rango[id] = e.target.value;
      document.querySelectorAll("#presets-diario button").forEach((b) => b.classList.remove("activo"));
      render();
    });
  }

  // Drilldown de la serie diaria: fuente → central.
  const selFuente = document.getElementById("drill-fuente");
  selFuente.replaceChildren(el("option", { value: "" }, "Todas"), ...FUENTES.map((s) => el("option", { value: s.clave }, s.nombre)));
  selFuente.addEventListener("change", () => irA({ fuente: selFuente.value }));
  document.getElementById("drill-central").addEventListener("change", (e) => irA({ fuente: estado.drill.fuente, central: e.target.value }));
  sincronizarDrill();

  const selDia = document.getElementById("dia");
  const preliminares = diasPreliminares();
  selDia.replaceChildren(...diasConsulta().reverse().map((f) => el("option", { value: f },
    `${fechaLarga(f)}${preliminares.includes(f) ? " (preliminar)" : ""}`)));
  selDia.addEventListener("change", () => { estado.dia = selDia.value; renderDia(); });
  const mover = (paso) => {
    const fechas = diasConsulta();
    const i = fechas.indexOf(estado.dia) + paso;
    if (i >= 0 && i < fechas.length) { estado.dia = fechas[i]; selDia.value = estado.dia; renderDia(); }
  };
  document.getElementById("dia-anterior").addEventListener("click", () => mover(-1));
  document.getElementById("dia-siguiente").addEventListener("click", () => mover(1));

  // Serie mensual: período por mes y año, acotado a los meses publicados.
  const claves = estado.mensual.map(claveMes);
  const [primerMes, ultimoMes] = [claves[0], claves[claves.length - 1]];
  const sel = Object.fromEntries(["mes-desde", "anio-desde", "mes-hasta", "anio-hasta"].map((id) => [id, document.getElementById(id)]));
  for (const id of ["mes-desde", "mes-hasta"]) {
    sel[id].replaceChildren(...MESES_LARGOS.map((m, i) => el("option", { value: String(i + 1).padStart(2, "0") }, m)));
  }
  for (const id of ["anio-desde", "anio-hasta"]) {
    sel[id].replaceChildren(...[...new Set(estado.mensual.map((f) => f.anio))].map((a) => el("option", { value: a }, a)));
  }
  const mostrarPeriodo = () => {
    for (const lado of ["desde", "hasta"]) {
      const anio = estado.periodo[lado].slice(0, 4);
      sel[`anio-${lado}`].value = anio;
      sel[`mes-${lado}`].value = estado.periodo[lado].slice(5);
      for (const o of sel[`mes-${lado}`].options) o.disabled = `${anio}-${o.value}` < primerMes || `${anio}-${o.value}` > ultimoMes;
    }
  };
  const marcarPreset = (meses) => document.querySelectorAll("#presets-mensual button")
    .forEach((b) => b.classList.toggle("activo", b.dataset.meses === meses));
  const fijarPeriodo = (meses) => {
    const desde = meses === "todo" ? primerMes : [restarMeses(ultimoMes, +meses - 1), primerMes].sort().pop();
    estado.periodo = { desde, hasta: ultimoMes };
    marcarPreset(meses);
    mostrarPeriodo();
  };
  document.querySelectorAll("#presets-mensual button").forEach((b) => b.addEventListener("click", () => {
    fijarPeriodo(b.dataset.meses); renderMensual();
  }));
  for (const s of Object.values(sel)) {
    s.addEventListener("change", () => {
      const acotar = (c) => (c < primerMes ? primerMes : c > ultimoMes ? ultimoMes : c);
      let desde = acotar(`${sel["anio-desde"].value}-${sel["mes-desde"].value}`);
      let hasta = acotar(`${sel["anio-hasta"].value}-${sel["mes-hasta"].value}`);
      if (desde > hasta) [desde, hasta] = [hasta, desde];
      estado.periodo = { desde, hasta };
      marcarPreset(null);
      mostrarPeriodo();
      renderMensual();
    });
  }
  if (claves.length) fijarPeriodo("todo");

  document.querySelectorAll(".ver-tabla").forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.grafico;
    estado.modoTabla[id] = !estado.modoTabla[id];
    b.textContent = estado.modoTabla[id] ? "Ver gráfico" : "Ver tabla";
    const nodo = document.getElementById(id);
    if (!estado.modoTabla[id]) { Plotly.purge(nodo); nodo.innerHTML = ""; nodo.style.height = ""; }
    render();
  }));

}

// ---------------------------------------------------------------- arranque

// Última vez que el robot leyó CENACE, aunque no haya encontrado datos nuevos. Si la API de GitHub
// no responde (tiene límite por IP), la página sigue igual sin ese dato.
async function mostrarUltimaRevision(usuario, repo) {
  try {
    const r = await fetch(`https://api.github.com/repos/${usuario}/${repo}/actions/workflows/robot.yml/runs?status=success&per_page=10`);
    if (!r.ok) return;
    const corrida = (await r.json()).workflow_runs.find((c) => c.event !== "push");
    if (!corrida) return;
    document.getElementById("meta-revision").textContent = "Última revisión del robot: " +
      new Intl.DateTimeFormat("es-EC", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Guayaquil" }).format(new Date(corrida.created_at));
  } catch { /* dato opcional */ }
}

async function cargar() {
  registrarLocale();

  const texto = (ruta) => fetch(ruta, { cache: "no-cache" }).then((r) => (r.ok ? r.text() : ""));
  const [resumen, curva, detalle, mensual, anual, operativo, hidro, huecos, trResumen, trCurva, trDetalle, capacidad, meta] = await Promise.all([
    texto("data/diario_resumen.csv"), texto("data/diario_curva.csv"), texto("data/diario_detalle.csv"),
    texto("data/mensual_tecnologia.csv"), texto("data/anual_produccion.csv"), texto("data/mensual_operativo.csv"),
    texto("data/hidrologia.csv"), texto("data/diario_huecos.csv"),
    texto("data/tiempo_real_resumen.csv"), texto("data/tiempo_real_curva.csv"), texto("data/tiempo_real_detalle.csv"),
    texto("data/capacidad_centrales.csv"), texto("data/meta.json"),
  ]);
  Object.assign(estado, {
    resumen: resumen ? parseCSV(resumen).sort((a, b) => a.fecha.localeCompare(b.fecha)) : [],
    curva: curva ? parseCSV(curva) : [], detalle: detalle ? parseCSV(detalle) : [],
    mensual: mensual ? parseCSV(mensual) : [], anual: anual ? parseCSV(anual) : [],
    operativo: operativo ? parseCSV(operativo) : [],
    hidro: hidro ? parseCSV(hidro).sort((a, b) => a.fecha.localeCompare(b.fecha)) : [],
    huecos: huecos ? parseCSV(huecos) : [],
    capacidad: capacidad ? parseCSV(capacidad) : [],
    tr: {
      resumen: trResumen ? parseCSV(trResumen) : [], curva: trCurva ? parseCSV(trCurva) : [], detalle: trDetalle ? parseCSV(trDetalle) : [],
    },
    meta: meta ? JSON.parse(meta) : null,
  });

  const ult = estado.resumen[estado.resumen.length - 1];
  document.getElementById("meta-cobertura").textContent = ult
    ? `${dias(estado.resumen.length)} · último: ${fechaLarga(ult.fecha)} (hace ${dias(rezagoDias(ult.fecha))})` : "Sin datos diarios todavía";
  if (estado.meta?.actualizado_utc) {
    document.getElementById("meta-actualizado").textContent = "Base actualizada: " +
      new Intl.DateTimeFormat("es-EC", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Guayaquil" })
        .format(new Date(estado.meta.actualizado_utc)) + " (hora de Ecuador)";
  }
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  if (m && repo) {
    document.getElementById("enlace-repo").href = `https://github.com/${m[1]}/${repo}`;
    mostrarUltimaRevision(m[1], repo);
  }

  estado.dia = ult?.fecha;
  fijarRango("90");
  iniciarControles();
  const inicial = location.hash.slice(1);
  const boton = document.querySelector(`.pestanas button[data-vista="${inicial}"]`);
  if (boton) boton.click(); else render();
}

window.addEventListener("DOMContentLoaded", () => {
  cargar().catch((e) => {
    document.querySelector("main").prepend(el("p", { class: "vacio" }, `No se pudieron cargar los datos: ${e.message}`));
  });
});
