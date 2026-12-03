"""Robot de la Información Operativa Diaria del CENACE (Ecuador).

Descarga la página pública de información operativa del Operador Nacional de
Electricidad, extrae la pestaña "Información operativa diaria" (el último día
completo publicado) y la acumula en archivos CSV dentro de data/.

También actualiza la serie mensual oficial por tecnología (desde 2010) que
CENACE publica en su página de indicadores.

Solo usa la biblioteca estándar de Python 3.10+.

Uso:
    python robot/cenace.py                 # descarga y actualiza data/
    python robot/cenace.py --archivo x.htm # procesa un HTML ya descargado
    python robot/cenace.py --inseguro      # sin verificar TLS (redes con proxy que inspecciona HTTPS)
"""

from __future__ import annotations

import argparse
import base64
import calendar
import csv
import datetime as dt
import gzip
import io
import json
import re
import ssl
import struct
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

RAIZ = Path(__file__).resolve().parent.parent
DATOS = RAIZ / "data"
CERT_INTERMEDIO = RAIZ / "certs" / "sectigo-dv-r36.pem"

URL_PAGINA = "https://www.cenace.gob.ec/info-operativa/InformacionOperativa.htm"
URL_INDICADORES = "https://www.cenace.gob.ec/wp-content/plugins/ez-addons/data/indicadores.xlsx"
URL_CELEC = "https://raw.githubusercontent.com/jp1309/celec/main/data/"
USER_AGENT = "Mozilla/5.0 (compatible; cenace-operacion-robot/1.0)"

MESES = {
    "enero": 1, "febrero": 2, "marzo": 3, "abril": 4, "mayo": 5, "junio": 6, "julio": 7,
    "agosto": 8, "septiembre": 9, "setiembre": 9, "octubre": 10, "noviembre": 11, "diciembre": 12,
}

# Columnas fijas de cada tabla; si CENACE agrega series nuevas se añaden al final.
COLUMNAS_RESUMEN = [
    "fecha", "produccion_total_mwh", "hidraulica_mwh", "termica_mwh", "no_convencional_mwh",
    "importacion_mwh", "exportacion_mwh", "demanda_max_mw", "hora_demanda_max",
    "demanda_min_mw", "hora_demanda_min", "fuente", "capturado_utc",
]
COLUMNAS_DETALLE = ["fecha", "grupo", "nombre", "mwh"]
COLUMNAS_CURVA = [
    "fecha", "hora", "hidraulica_mw", "renovable_mw", "termica_mw", "importacion_mw",
    "exportacion_mw", "produccion_total_mw", "demanda_nacional_mw",
]
# Campos que no cuentan como "cambio de datos" al comparar una nueva captura.
CAMPOS_TRAZABILIDAD = {"fuente", "capturado_utc", "origen"}

# Etiquetas de la página (sin tildes, en mayúsculas) -> clave interna.
COMPONENTES = {
    "PRODUCCION TOTAL": "produccion_total",
    "HIDRAULICA": "hidraulica",
    "HIDROELECTRICA": "hidraulica",
    "TERMICA": "termica",
    "R. NO CONVENCIONAL": "no_convencional",
    "RENOVABLE": "no_convencional",
    "IMPORTACION": "importacion",
    "EXPORTACION": "exportacion",
}
SERIES_CURVA = {
    "HIDRAULICA": "hidraulica_mw",
    "RENOVABLE": "renovable_mw",
    "TERMICA": "termica_mw",
    "IMPORTACION": "importacion_mw",
    "EXPORTACION": "exportacion_mw",
    "PRODUCCION TOTAL": "produccion_total_mw",
    "DEMANDA NACIONAL": "demanda_nacional_mw",
}
GRUPOS_DETALLE = ["hidraulica", "termica_y_otras"]
COMPONENTES_PRODUCCION = ["produccion_total", "hidraulica", "termica", "no_convencional", "importacion", "exportacion"]
COLUMNAS_HIDROLOGIA = ["fecha", "mazar_cota_msnm", "mazar_caudal_m3s", "coca_caudal_m3s", "paute_caudal_m3s"]
# Capturas de tiempo real: desde esta hora de la curva ya incluyen el pico de la noche que empieza.
# Antes de eso aportan poco y solo llenarían el historial con commits.
HORA_MINIMA_CAPTURA = "18:00"
COLUMNAS_MENSUAL_OPERATIVO = [
    "anio", "mes", "hasta_dia", "completo", *[f"{k}_mwh" for k in COMPONENTES_PRODUCCION],
    "demanda_max_mw", "fecha_demanda_max", "capturado_utc", "origen",
]
COLUMNAS_HUECOS = ["desde", "hasta", "dias", *[f"{k}_mwh" for k in COMPONENTES_PRODUCCION], "metodo"]
METODO_ACUMULADO = "diferencia del acumulado anual"
METODO_NO_SEGUIDOS = "diferencia del acumulado anual (días no seguidos)"
# Los días sin publicar deben sumar algo parecido a los días publicados que los rodean (en oct-nov
# 2026 quedaron entre 0,93 y 1,04 veces; un día va de 88 a 109 mil MWh). Fuera de ±25 %, el acumulado
# anual de alguna página venía incompleto (el del 20-nov-2026 no incluía el 19) y se busca otra
# página, hasta HUECO_ANCLAS_EXTRA más adelante o atrás. Con ±25 % se nota un día de más o de menos
# en saltos de hasta 3 días.
HUECO_TOLERANCIA = 0.25
HUECO_ANCLAS_EXTRA = 3


class ErrorFormato(Exception):
    """La página no tiene la estructura esperada (CENACE cambió el formato)."""


# --------------------------------------------------------------------------- descarga

def _contexto_tls(inseguro: bool) -> ssl.SSLContext:
    if inseguro:
        return ssl._create_unverified_context()
    ctx = ssl.create_default_context()
    # El servidor de CENACE no envía el certificado intermedio de Sectigo; lo
    # agregamos para que la cadena se pueda validar hasta la raíz de confianza.
    if CERT_INTERMEDIO.exists():
        ctx.load_verify_locations(cafile=str(CERT_INTERMEDIO))
    return ctx


def descargar(url: str, inseguro: bool = False, intentos: int = 3) -> bytes:
    pedido = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    ctx = _contexto_tls(inseguro)
    for intento in range(1, intentos + 1):
        try:
            with urllib.request.urlopen(pedido, context=ctx, timeout=90) as r:
                datos = r.read()
            if datos[:2] == b"\x1f\x8b":
                datos = gzip.decompress(datos)
            return datos
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if isinstance(getattr(e, "reason", None), ssl.SSLCertVerificationError) or intento == intentos:
                raise
            print(f"  intento {intento} falló ({e}); reintento…", file=sys.stderr)
            time.sleep(15 * intento)
    raise RuntimeError("inalcanzable")


# --------------------------------------------------------------------------- parser

def _normalizar(texto: str) -> str:
    sin_tildes = unicodedata.normalize("NFKD", texto).encode("ascii", "ignore").decode()
    return re.sub(r"\s+", " ", sin_tildes).strip().upper()


def _numero(texto: str) -> float:
    limpio = re.sub(r"[\s  ]", "", texto)
    return float(limpio)


def _decodificar(valor):
    """Plotly >= 6 guarda los arreglos numéricos como base64 ({dtype, bdata})."""
    if isinstance(valor, dict) and "bdata" in valor:
        crudo = base64.b64decode(valor["bdata"])
        fmt = {"f8": "d", "f4": "f", "i4": "i", "i2": "h", "i1": "b", "u1": "B", "u2": "H", "u4": "I"}[valor["dtype"]]
        n = len(crudo) // struct.calcsize(fmt)
        return list(struct.unpack(f"<{n}{fmt}", crudo))
    return valor


def _pestanas(pagina: str) -> list[str]:
    cortes = [m.start() for m in re.finditer(r'<div class="tab-content', pagina)]
    if not cortes:
        raise ErrorFormato("no se encontraron pestañas (div.tab-content)")
    return [pagina[a:b] for a, b in zip(cortes, cortes[1:] + [len(pagina)])]


def _graficos(segmento: str) -> list[list[dict]]:
    decodificador = json.JSONDecoder()
    graficos = []
    for m in re.finditer(r'Plotly\.newPlot\(\s*"[^"]*"\s*,\s*', segmento):
        trazas, _ = decodificador.raw_decode(segmento, m.end())
        graficos.append(trazas)
    return graficos


def _pestana(pagina: str, palabra: str) -> str:
    """La pestaña cuyo título contiene `palabra` (en mayúsculas y sin tildes)."""
    segmento = next((p for p in _pestanas(pagina) if palabra in _normalizar(re.sub(r"<[^>]+>", " ", p[:3000]))), None)
    if segmento is None:
        raise ErrorFormato(f"no se encontró la pestaña de información operativa {palabra.lower()}")
    return segmento


def _produccion(segmento: str, referencia: str, avisar: bool = True) -> dict[str, float]:
    """Producción total y componentes de una pestaña (en la unidad que muestra la página)."""
    # Cajas de resumen (valores redondeados que muestra la página).
    cajas = {}
    for etiqueta, valor in re.findall(r'<div class="resumen-box [^"]*">\s*<div>([^<]+)</div>\s*<div>([^<]+)</div>', segmento):
        clave = COMPONENTES.get(_normalizar(etiqueta))
        if clave:
            cajas[clave] = _numero(valor)
    if "produccion_total" not in cajas:
        raise ErrorFormato("no se encontró la caja de PRODUCCIÓN TOTAL")

    # Componentes con decimales desde el gráfico de torta; si falta, las cajas.
    componentes = {k: v for k, v in cajas.items() if k != "produccion_total"}
    torta = next((g[0] for g in _graficos(segmento) if g and g[0].get("type") == "pie"), None)
    if torta:
        for etiqueta, valor in zip(torta.get("labels", []), _decodificar(torta.get("values", []))):
            clave = COMPONENTES.get(_normalizar(etiqueta))
            if clave:
                componentes[clave] = float(valor)
    total = cajas["produccion_total"]
    suma = sum(componentes.get(k, 0.0) for k in ("hidraulica", "termica", "no_convencional", "importacion"))
    if abs(suma - total) <= 1.0:
        total = suma
    elif avisar:
        print(f"  aviso {referencia}: la suma de componentes ({suma:.1f}) no cuadra con el total ({total:.0f})", file=sys.stderr)
    return {"produccion_total": total, **componentes}


def _fecha_pestana(segmento: str) -> dt.date:
    m = re.search(r"(\d{1,2})\s+de\s+([a-záéíóúñ]+)\s+de\s+(\d{4})", segmento[:4000], re.I)
    if not m:
        raise ErrorFormato("no se encontró una fecha con formato 'D de mes de AAAA'")
    mes = MESES.get(_normalizar(m.group(2)).lower())
    if not mes:
        raise ErrorFormato(f"mes desconocido: {m.group(2)}")
    return dt.date(int(m.group(3)), mes, int(m.group(1)))


def _fmt(valor) -> str:
    if valor is None:
        return ""
    if isinstance(valor, float):
        return f"{valor:.4f}".rstrip("0").rstrip(".")
    return str(valor)


def extraer_diario(pagina: str, fuente: str = "cenace") -> dict:
    """Extrae la pestaña "Información operativa diaria" de la página de CENACE.

    Devuelve {"fecha", "resumen": dict, "detalle": [dict], "curva": [dict]}.
    """
    return _extraer_dia(_pestana(pagina, "DIARIA"), fuente)


def extraer_tiempo_real(pagina: str) -> dict:
    """Extrae la pestaña de producción en tiempo real: el día en curso hasta la última hora con datos.

    Devuelve lo mismo que extraer_diario más "hasta_hora". La pestaña no trae "Otras Hidro", que se
    calcula como el resto de la hidráulica, igual que en la pestaña diaria.
    """
    dia = _extraer_dia(_pestana(pagina, "TIEMPO REAL"), "tiempo_real", avisar=False)
    # Las horas que aún no ocurren vienen vacías.
    dia["curva"] = [f for f in dia["curva"] if f.get("produccion_total_mw")]
    if not dia["curva"]:
        raise ErrorFormato("la pestaña de tiempo real no tiene datos en la curva")
    dia["hasta_hora"] = dia["curva"][-1]["hora"]
    dia["resumen"]["hasta_hora"] = dia["hasta_hora"]

    fecha = dia["fecha"].isoformat()
    nombradas = [d for d in dia["detalle"] if d["grupo"] == "hidraulica"]
    if not any(d["nombre"] == "Otras Hidro" for d in nombradas):
        resto = float(dia["resumen"].get("hidraulica_mwh") or 0) - sum(float(d["mwh"]) for d in nombradas)
        if resto > 0:
            dia["detalle"].append({"fecha": fecha, "grupo": "hidraulica", "nombre": "Otras Hidro", "mwh": _fmt(float(round(resto)))})
    return dia


def _extraer_dia(segmento: str, fuente: str, avisar: bool = True) -> dict:
    fecha = _fecha_pestana(segmento)
    produccion = _produccion(segmento, str(fecha), avisar=avisar)

    graficos = _graficos(segmento)
    barras = [g for g in graficos if g and all(t.get("type") == "bar" for t in g)]
    curva = next((g for g in graficos if g and any(t.get("stackgroup") or t.get("mode") == "lines" for t in g)), None)

    detalle = []
    for grupo, grafico in zip(GRUPOS_DETALLE, barras):
        for traza in grafico:
            y = _decodificar(traza.get("y", []))
            if y:
                detalle.append({"fecha": fecha.isoformat(), "grupo": grupo,
                                "nombre": traza.get("name", "").strip(), "mwh": _fmt(float(y[0]))})

    filas_curva = []
    if curva:
        horas = None
        series = {}
        for traza in curva:
            horas = horas or _decodificar(traza.get("x", []))
            nombre = _normalizar(traza.get("name", ""))
            columna = SERIES_CURVA.get(nombre) or re.sub(r"[^a-z0-9]+", "_", nombre.lower()).strip("_") + "_mw"
            # En el área apilada, "Hidráulica" se dibuja neta de exportación; el
            # valor real va en customdata.
            extra = _decodificar(traza.get("customdata"))
            plano = isinstance(extra, list) and all(isinstance(v, (int, float)) or v is None for v in extra)
            series[columna] = extra if plano and extra else _decodificar(traza.get("y", []))
        for i, hora in enumerate(horas or []):
            fila = {"fecha": fecha.isoformat(), "hora": hora}
            for columna, valores in series.items():
                v = valores[i] if i < len(valores) else None
                fila[columna] = _fmt(float(v)) if v is not None and v == v else ""  # v != v: NaN
            filas_curva.append(fila)

    resumen = {
        "fecha": fecha.isoformat(),
        **{f"{k}_mwh": _fmt(produccion.get(k)) for k in COMPONENTES_PRODUCCION},
        "fuente": fuente,
        "capturado_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    demanda = [(f["hora"], float(f["demanda_nacional_mw"])) for f in filas_curva if f.get("demanda_nacional_mw")]
    if demanda:
        hmax, vmax = max(demanda, key=lambda x: x[1])
        hmin, vmin = min(demanda, key=lambda x: x[1])
        resumen.update(demanda_max_mw=_fmt(vmax), hora_demanda_max=hmax, demanda_min_mw=_fmt(vmin), hora_demanda_min=hmin)

    return {"fecha": fecha, "resumen": resumen, "detalle": detalle, "curva": filas_curva}


def extraer_mensual(pagina: str) -> dict:
    """Extrae la pestaña "Información operativa mensual" (mes en curso, acumulado).

    Devuelve una fila con el mes, hasta qué día va el acumulado, la producción
    por fuente, importación y exportación (MWh) y la demanda máxima del mes.
    """
    mensual = _pestana(pagina, "MENSUAL")
    texto = _normalizar(re.sub(r"<[^>]+>", " ", mensual[:4000])).lower()
    m = re.search(r"([a-z]+) de (\d{4})(?: \(hasta el dia (\d{1,2})\))?", texto)
    if not m or m.group(1) not in MESES:
        raise ErrorFormato("no se encontró el período de la pestaña mensual")
    anio, mes = int(m.group(2)), MESES[m.group(1)]
    dias_mes = calendar.monthrange(anio, mes)[1]
    # Sin "(hasta el día N)" se asume el acumulado del mes completo.
    hasta = int(m.group(3)) if m.group(3) else dias_mes
    produccion = _produccion(mensual, f"{anio}-{mes:02d}")

    fila = {
        "anio": anio, "mes": mes, "hasta_dia": hasta, "completo": "si" if hasta >= dias_mes else "no",
        **{f"{k}_mwh": _fmt(produccion.get(k)) for k in COMPONENTES_PRODUCCION},
        "capturado_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    # La curva de la pestaña mensual es la del día de demanda máxima del mes.
    nota = re.search(r"Demanda m.xima mensual:([^<]+)", mensual)
    if nota:
        fila["fecha_demanda_max"] = _fecha_pestana(nota.group(1)).isoformat()
    curva = next((g for g in _graficos(mensual) if g and any(t.get("mode") == "lines" for t in g)), [])
    demanda = next((t for t in curva if _normalizar(t.get("name", "")) == "DEMANDA NACIONAL"), None)
    if demanda:
        valores = [v for v in _decodificar(demanda.get("y", [])) if v is not None]
        if valores:
            fila["demanda_max_mw"] = _fmt(float(max(valores)))
    return fila


def _acumulado_anual(pagina: str) -> dict:
    """Acumulado del año según la pestaña anual: fecha hasta la que llega y componentes en MWh."""
    anual = _pestana(pagina, "ANUAL")
    texto = _normalizar(re.sub(r"<[^>]+>", " ", anual[:4000])).lower()
    m = re.search(r"(\d{4}) \(hasta el dia (\d{1,2}) de ([a-z]+)\)", texto)
    if not m or m.group(3) not in MESES:
        raise ErrorFormato("no se encontró el período de la pestaña anual")
    produccion = _produccion(anual, m.group(0))  # la pestaña anual está en GWh
    return {
        "fecha": dt.date(int(m.group(1)), MESES[m.group(3)], int(m.group(2))),
        **{k: produccion.get(k, 0.0) * 1000 for k in COMPONENTES_PRODUCCION},
    }


# --------------------------------------------------------------------------- almacenamiento

def _leer_csv(ruta: Path) -> tuple[list[str], list[dict]]:
    if not ruta.exists():
        return [], []
    with ruta.open(encoding="utf-8-sig", newline="") as f:
        lector = csv.DictReader(f)
        return list(lector.fieldnames or []), list(lector)


def _escribir_csv(ruta: Path, columnas: list[str], filas: list[dict]) -> None:
    ruta.parent.mkdir(parents=True, exist_ok=True)
    with ruta.open("w", encoding="utf-8-sig", newline="") as f:
        escritor = csv.DictWriter(f, fieldnames=columnas, lineterminator="\n", extrasaction="ignore")
        escritor.writeheader()
        escritor.writerows(filas)


def _comparable(filas: list[dict]) -> list[tuple]:
    return sorted(tuple(sorted((k, v or "") for k, v in f.items() if k not in CAMPOS_TRAZABILIDAD and v)) for f in filas)


def guardar_dia(dia: dict, html: str | None = None, sobrescribir: bool = True, datos: Path = DATOS) -> str:
    """Inserta o actualiza un día en los CSV. Devuelve 'nuevo', 'actualizado' o 'sin cambios'."""
    fecha = dia["fecha"].isoformat()
    tablas = [
        ("diario_resumen.csv", COLUMNAS_RESUMEN, [dia["resumen"]]),
        ("diario_detalle.csv", COLUMNAS_DETALLE, dia["detalle"]),
        ("diario_curva.csv", COLUMNAS_CURVA, dia["curva"]),
    ]
    actuales = {nombre: _leer_csv(datos / nombre) for nombre, _, _ in tablas}
    existe = any(f.get("fecha") == fecha for f in actuales["diario_resumen.csv"][1])
    if existe and not sobrescribir:
        return "sin cambios"
    if existe and all(
        _comparable([f for f in actuales[nombre][1] if f.get("fecha") == fecha]) == _comparable(nuevas)
        for nombre, _, nuevas in tablas
    ):
        return "sin cambios"

    for nombre, base, nuevas in tablas:
        columnas, filas = actuales[nombre]
        columnas = list(dict.fromkeys(base + columnas + [c for f in nuevas for c in f]))
        filas = [f for f in filas if f.get("fecha") != fecha] + nuevas
        filas.sort(key=lambda f: (f.get("fecha", ""), f.get("hora", ""), f.get("grupo", "")))
        _escribir_csv(datos / nombre, columnas, filas)

    if html is not None:
        crudo = datos / "raw" / fecha[:4] / f"{fecha}.html.gz"
        crudo.parent.mkdir(parents=True, exist_ok=True)
        with gzip.GzipFile(crudo, "wb", mtime=0) as f:
            f.write(html.encode("utf-8"))
    return "actualizado" if existe else "nuevo"


def guardar_tiempo_real(dia: dict, datos: Path = DATOS, desde_hora: str = HORA_MINIMA_CAPTURA) -> str:
    """Guarda en tiempo_real_*.csv la captura más completa de cada día.

    Es un dato preliminar y parcial, para los días que CENACE luego se salte en su pestaña diaria.
    Devuelve 'temprano', 'sin cambios', 'nuevo' o 'actualizado'.
    """
    if dia["hasta_hora"] < desde_hora:
        return "temprano"
    fecha = dia["fecha"].isoformat()
    resumen_previo = _leer_csv(datos / "tiempo_real_resumen.csv")[1]
    previa = next((f for f in resumen_previo if f["fecha"] == fecha), None)
    if previa and previa["hasta_hora"] >= dia["hasta_hora"]:
        return "sin cambios"
    for nombre, base, nuevas in (
        ("tiempo_real_resumen.csv", ["fecha", "hasta_hora", *COLUMNAS_RESUMEN[1:]], [dia["resumen"]]),
        ("tiempo_real_detalle.csv", COLUMNAS_DETALLE, dia["detalle"]),
        ("tiempo_real_curva.csv", COLUMNAS_CURVA, dia["curva"]),
    ):
        columnas, filas = _leer_csv(datos / nombre)
        columnas = list(dict.fromkeys(base + columnas + [c for f in nuevas for c in f]))
        filas = [f for f in filas if f.get("fecha") != fecha] + nuevas
        filas.sort(key=lambda f: (f.get("fecha", ""), f.get("hora", ""), f.get("grupo", "")))
        _escribir_csv(datos / nombre, columnas, filas)
    return "actualizado" if previa else "nuevo"


def guardar_mes(fila: dict, datos: Path = DATOS) -> str:
    """Inserta o actualiza el acumulado de un mes en mensual_operativo.csv."""
    ruta = datos / "mensual_operativo.csv"
    columnas, filas = _leer_csv(ruta)
    nueva = {k: str(v) for k, v in fila.items()}
    clave = (nueva["anio"], nueva["mes"])
    previa = next((f for f in filas if (f["anio"], f["mes"]) == clave), None)
    if previa and (int(previa["hasta_dia"]) > int(nueva["hasta_dia"]) or _comparable([previa]) == _comparable([nueva])):
        return "sin cambios"  # tampoco se retrocede a un acumulado más corto
    columnas = list(dict.fromkeys(COLUMNAS_MENSUAL_OPERATIVO + columnas + list(nueva)))
    filas = [f for f in filas if (f["anio"], f["mes"]) != clave] + [nueva]
    filas.sort(key=lambda f: (int(f["anio"]), int(f["mes"])))
    _escribir_csv(ruta, columnas, filas)
    return "actualizado" if previa else "nuevo"


def _pagina_guardada(fecha: str, datos: Path) -> str | None:
    ruta = datos / "raw" / fecha[:4] / f"{fecha}.html.gz"
    if not ruta.exists():
        return None
    with gzip.open(ruta, "rt", encoding="utf-8") as f:
        return f.read()


def actualizar_huecos(datos: Path = DATOS) -> bool:
    """Reconstruye lo que CENACE no publicó cuando su pestaña diaria salta fechas.

    Los días que se saltó sí están en su acumulado anual: la diferencia entre dos capturas, menos los
    días publicados entre ellas, es la suma de los días faltantes (no se pueden separar entre sí ni
    por central). Si la suma no es creíble, el acumulado de una de las páginas venía incompleto y se
    toma una página más adelante (o más atrás), juntando dos saltos en una sola fila. Si el salto
    cruza de mes, la misma cuenta permite cerrar el mes anterior.
    """
    _, resumen = _leer_csv(datos / "diario_resumen.csv")
    por_fecha = {r["fecha"]: r for r in resumen}
    fechas = sorted(por_fecha)
    columnas_mes, meses = _leer_csv(datos / "mensual_operativo.csv")
    limpio = lambda v: _fmt(0.0 if abs(v) < 0.005 else float(v))  # noqa: E731
    total = lambda f: float(por_fecha[f].get("produccion_total_mwh") or 0)  # noqa: E731
    acumulados = {}

    def acumulado(fecha: str) -> dict:
        if fecha not in acumulados:
            html = _pagina_guardada(fecha, datos)
            if html is None:
                raise ErrorFormato(f"falta la copia de la página del {fecha}")
            acum = _acumulado_anual(html)
            if acum["fecha"] != dt.date.fromisoformat(fecha):
                raise ErrorFormato(f"el acumulado anual del {fecha} no llega a la misma fecha que la pestaña diaria")
            acumulados[fecha] = (acum, html)
        return acumulados[fecha]

    def calcular(a: int, b: int) -> tuple[list[str], dict, dict]:
        """Días sin publicar entre fechas[a] y fechas[b], y su suma según el acumulado anual."""
        p, d = dt.date.fromisoformat(fechas[a]), dt.date.fromisoformat(fechas[b])
        if p.year != d.year:
            raise ErrorFormato("el salto cruza de año y el acumulado anual se reinicia")
        faltan = [x.isoformat() for x in (p + dt.timedelta(days=n) for n in range(1, (d - p).days))
                  if x.isoformat() not in por_fecha]
        acum_p, acum_d = acumulado(fechas[a])[0], acumulado(fechas[b])[0]
        diferencia = {k: acum_d[k] - acum_p[k] for k in COMPONENTES_PRODUCCION}
        publicados = fechas[a + 1:b + 1]
        suma = {k: diferencia[k] - sum(float(por_fecha[f].get(f"{k}_mwh") or 0) for f in publicados)
                for k in COMPONENTES_PRODUCCION}
        return faltan, diferencia, suma

    def creible(a: int, b: int, faltan: list[str], suma: dict) -> bool:
        tipico = len(faltan) * (total(fechas[a]) + total(fechas[b])) / 2
        return (1 - HUECO_TOLERANCIA) * tipico <= suma["produccion_total"] <= (1 + HUECO_TOLERANCIA) * tipico

    huecos = []
    libre, i = 0, 0  # libre: primera página que ningún salto anterior usó por dentro
    while i < len(fechas) - 1:
        if (dt.date.fromisoformat(fechas[i + 1]) - dt.date.fromisoformat(fechas[i])).days == 1:
            i += 1
            continue
        # Primero el salto tal cual; si no es creíble, se corre una página adelante y luego atrás.
        candidatos = [(i - atras, i + 1 + extra - atras) for extra in range(HUECO_ANCLAS_EXTRA + 1)
                      for atras in range(extra + 1)]
        elegido, motivo = None, None
        for a, b in candidatos:
            if a < libre or b >= len(fechas):
                continue
            try:
                faltan, diferencia, suma = calcular(a, b)
            except ErrorFormato as e:
                motivo = motivo or str(e)
                continue
            if creible(a, b, faltan, suma):
                elegido = (a, b, faltan, diferencia, suma)
                break
            motivo = motivo or (f"la suma da {suma['produccion_total']:,.0f} MWh para {len(faltan)} día(s); "
                                "el acumulado anual de alguna página venía incompleto")
        if elegido is None:
            print(f"::warning::No se pudieron calcular los días entre {fechas[i]} y {fechas[i + 1]}: {motivo}")
            i += 1
            continue
        a, b, faltan, diferencia, suma = elegido
        seguidos = len(faltan) == (dt.date.fromisoformat(faltan[-1]) - dt.date.fromisoformat(faltan[0])).days + 1
        if not seguidos or (a, b) != (i, i + 1):
            print(f"Días sin publicar {', '.join(faltan)}: calculados entre las páginas del {fechas[a]} y del {fechas[b]}.")
        huecos.append({
            "desde": faltan[0], "hasta": faltan[-1], "dias": len(faltan),
            **{f"{k}_mwh": limpio(suma[k]) for k in COMPONENTES_PRODUCCION},
            "metodo": METODO_ACUMULADO if seguidos else METODO_NO_SEGUIDOS,
        })
        libre, i = b, b
        # Salto al mes siguiente: lo que no es del mes nuevo completa el mes anterior.
        p, d = dt.date.fromisoformat(fechas[a]), dt.date.fromisoformat(fechas[b])
        if d.month != p.month + 1:
            continue
        fila = next((m for m in meses if (int(m["anio"]), int(m["mes"])) == (p.year, p.month)), None)
        if fila is None or (fila.get("completo") == "si" and fila.get("origen") != METODO_ACUMULADO):
            continue
        mes_p, mes_d = extraer_mensual(acumulado(fechas[a])[1]), extraer_mensual(acumulado(fechas[b])[1])
        for k in COMPONENTES_PRODUCCION:
            fila[f"{k}_mwh"] = limpio(float(mes_p[f"{k}_mwh"]) + diferencia[k] - float(mes_d[f"{k}_mwh"]))
        fila.update(hasta_dia=str(calendar.monthrange(p.year, p.month)[1]), completo="si", origen=METODO_ACUMULADO)

    cambios = _escribir_si_cambia(datos / "diario_huecos.csv", COLUMNAS_HUECOS, huecos)
    if meses:
        columnas = list(dict.fromkeys(COLUMNAS_MENSUAL_OPERATIVO + columnas_mes))
        cambios |= _escribir_si_cambia(datos / "mensual_operativo.csv", columnas, meses)
    return cambios


# --------------------------------------------------------------------------- serie mensual oficial

def _leer_xlsx(contenido: bytes) -> dict[str, list[list[str]]]:
    """Lector mínimo de .xlsx (valores de celdas) sin dependencias externas."""
    import io
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    rel_ns = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
    z = zipfile.ZipFile(io.BytesIO(contenido))
    compartidos = []
    if "xl/sharedStrings.xml" in z.namelist():
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", ns):
            compartidos.append("".join(t.text or "" for t in si.iter(f"{{{ns['m']}}}t")))
    rels = {r.get("Id"): r.get("Target") for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
    hojas = {}
    for hoja in ET.fromstring(z.read("xl/workbook.xml")).find("m:sheets", ns):
        destino = rels[hoja.get(rel_ns)].lstrip("/")
        destino = destino if destino.startswith("xl/") else f"xl/{destino}"
        filas = []
        for fila in ET.fromstring(z.read(destino)).iter(f"{{{ns['m']}}}row"):
            valores = []
            for celda in fila.findall("m:c", ns):
                col = re.match(r"[A-Z]+", celda.get("r", "A")).group()
                idx = 0
                for letra in col:
                    idx = idx * 26 + ord(letra) - 64
                while len(valores) < idx - 1:
                    valores.append("")
                v = celda.find("m:v", ns)
                if celda.get("t") == "inlineStr":
                    texto = "".join(t.text or "" for t in celda.iter(f"{{{ns['m']}}}t"))
                elif v is None:
                    texto = ""
                elif celda.get("t") == "s":
                    texto = compartidos[int(v.text)]
                else:
                    texto = v.text or ""
                valores.append(texto.strip())
            filas.append(valores)
        hojas[hoja.get("name")] = filas
    return hojas


def _slug(texto: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", _normalizar(texto).lower()).strip("_")


def actualizar_mensual(contenido: bytes, datos: Path = DATOS) -> bool:
    """Convierte indicadores.xlsx en mensual_tecnologia.csv y anual_produccion.csv."""
    hojas = _leer_xlsx(contenido)
    cambios = False

    filas = [f for f in hojas.get("datos", []) if any(f)]
    if filas:
        cab = [_slug(c) for c in filas[0]]
        salida = []
        for f in filas[1:]:
            reg = dict(zip(cab, f))
            mes = MESES.get(_normalizar(reg.get("mes", "")).lower())
            if not reg.get("ano") or not mes:
                continue
            fila = {"anio": reg["ano"], "mes": mes}
            for c in cab:
                if c not in ("ano", "mes") and reg.get(c, "") != "":
                    fila[f"{c}_gwh"] = _fmt(float(reg[c]))
            salida.append(fila)
        columnas = ["anio", "mes"] + [f"{c}_gwh" for c in cab if c not in ("ano", "mes")]
        cambios |= _escribir_si_cambia(datos / "mensual_tecnologia.csv", columnas, salida)

    filas = [f for f in hojas.get("produccion", []) if any(f)]
    if filas:
        cab = [_slug(c) for c in filas[0]]
        nombres = {"ano": "anio", "produccion": "produccion_gwh",
                   "generacion_demanda_interna": "demanda_interna_gwh",
                   "exportacion_colombia_y_peru": "exportacion_gwh", "comentario": "comentario"}
        salida = []
        for f in filas[1:]:
            reg = dict(zip(cab, f))
            if not reg.get("ano"):
                continue
            fila = {}
            for c, v in reg.items():
                nombre = nombres.get(c, c)
                fila[nombre] = _fmt(float(v)) if nombre.endswith("_gwh") and v else v
            salida.append(fila)
        columnas = list(dict.fromkeys(nombres.get(c, c) for c in cab))
        cambios |= _escribir_si_cambia(datos / "anual_produccion.csv", columnas, salida)
    return cambios


def _escribir_si_cambia(ruta: Path, columnas: list[str], filas: list[dict]) -> bool:
    columnas_previas, previas = _leer_csv(ruta)
    if columnas_previas == columnas and previas == [{c: str(f.get(c, "")) for c in columnas} for f in filas]:
        return False
    _escribir_csv(ruta, columnas, filas)
    return True


# --------------------------------------------------------------------------- hidrología (repo jp1309/celec)

def actualizar_hidrologia(contenido_hidro: bytes, contenido_coca: bytes, datos: Path = DATOS) -> bool:
    """Guarda en hidrologia.csv la cota y el caudal de Mazar y los caudales de la cuenca del Paute y del río Coca.

    Los datos vienen de los CSV que publica el repositorio jp1309/celec (API de CELEC).
    Algunos valores en 0 de la fuente son datos faltantes y se dejan vacíos.
    """
    filas: dict[str, dict] = {}

    def poner(fecha: str, columna: str, valor: str) -> None:
        try:
            numero = float(valor)
        except (TypeError, ValueError):
            return
        if numero > 0:
            filas.setdefault(fecha, {"fecha": fecha})[columna] = _fmt(numero)

    columnas_celec = {("Mazar", "Cota (msnm)"): "mazar_cota_msnm", ("Mazar", "Caudal (m³/s)"): "mazar_caudal_m3s",
                      ("Cuenca del Rio Paute", "Caudal (m³/s)"): "paute_caudal_m3s"}
    for r in csv.DictReader(io.StringIO(contenido_hidro.decode("utf-8-sig"))):
        columna = columnas_celec.get((r.get("series"), r.get("metric")))
        if columna and r.get("is_placeholder", "0") in ("0", "", "False", "false"):
            poner(r["date"], columna, r.get("value"))
    for r in csv.DictReader(io.StringIO(contenido_coca.decode("utf-8-sig"))):
        poner(r["date"], "coca_caudal_m3s", r.get("coca"))
    # La cuenca del Paute (Mazar + cuenca intermedia hasta Amaluza) siempre trae más agua que Mazar.
    # Si llega idéntica, es una copia de Mazar (pasó en jp1309/celec del 2025-12-21 al 2026-11-18)
    # y se deja vacía.
    for fila in filas.values():
        if fila.get("paute_caudal_m3s") and fila.get("paute_caudal_m3s") == fila.get("mazar_caudal_m3s"):
            del fila["paute_caudal_m3s"]
    return _escribir_si_cambia(datos / "hidrologia.csv", COLUMNAS_HIDROLOGIA, [filas[k] for k in sorted(filas)])


# --------------------------------------------------------------------------- metadatos

def actualizar_meta(datos: Path = DATOS) -> None:
    _, resumen = _leer_csv(datos / "diario_resumen.csv")
    _, mensual = _leer_csv(datos / "mensual_tecnologia.csv")
    fechas = sorted(f["fecha"] for f in resumen)
    meta = {
        "actualizado_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "fuente": URL_PAGINA,
        "diario": {"dias": len(fechas), "desde": fechas[0] if fechas else None, "hasta": fechas[-1] if fechas else None},
        "mensual": {
            "meses": len(mensual),
            "desde": f"{mensual[0]['anio']}-{int(mensual[0]['mes']):02d}" if mensual else None,
            "hasta": f"{mensual[-1]['anio']}-{int(mensual[-1]['mes']):02d}" if mensual else None,
        },
    }
    (datos / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


# --------------------------------------------------------------------------- principal

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Actualiza la base de información operativa diaria del CENACE.")
    parser.add_argument("--archivo", type=Path, help="procesar un HTML local en lugar de descargar la página")
    parser.add_argument("--inseguro", action="store_true",
                        help="no verificar el certificado TLS (solo para redes con proxy que inspecciona HTTPS)")
    parser.add_argument("--sin-mensual", action="store_true", help="no actualizar la serie mensual oficial")
    args = parser.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    if args.archivo:
        html = args.archivo.read_text(encoding="utf-8")
    else:
        print(f"Descargando {URL_PAGINA}")
        html = descargar(URL_PAGINA, inseguro=args.inseguro).decode("utf-8", errors="replace")

    dia = extraer_diario(html, fuente="cenace")
    estado = guardar_dia(dia, html=html, sobrescribir=True)
    r = dia["resumen"]
    print(f"Día {dia['fecha']}: {estado} | producción {r['produccion_total_mwh']} MWh, "
          f"demanda máx. {r.get('demanda_max_mw', '?')} MW a las {r.get('hora_demanda_max', '?')} | "
          f"{len(dia['detalle'])} centrales/grupos, {len(dia['curva'])} puntos de curva")
    cambios = estado != "sin cambios"

    # Diagnóstico: distingue una página vieja (también el tiempo real) de una pestaña diaria atrasada.
    tiempo_real = re.search(r"<span>([^<]+)</span>", _pestanas(html)[0])
    print(f"Página de CENACE: tiempo real «{tiempo_real.group(1) if tiempo_real else '?'}», pestaña diaria {dia['fecha']}")
    hoy_ecuador = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=5)).date()
    if (hoy_ecuador - dia["fecha"]).days > 4:
        print(f"::warning::La pestaña diaria de CENACE sigue en {dia['fecha']} ({(hoy_ecuador - dia['fecha']).days} días de atraso).")

    # Captura de tiempo real: por sí sola no cuenta como cambio, porque el sitio solo la muestra
    # cuando CENACE se salta un día, y eso se sabe al llegar un día oficial posterior.
    try:
        captura = extraer_tiempo_real(html)
        print(f"Tiempo real {captura['fecha']} hasta las {captura['hasta_hora']}: {guardar_tiempo_real(captura)}")
    except ErrorFormato as e:
        print(f"::warning::No se pudo leer la pestaña de tiempo real de CENACE: {e}")

    # El acumulado del mes es complementario: si falla se avisa en GitHub pero el día se guarda igual.
    try:
        mes = extraer_mensual(html)
        estado_mes = guardar_mes(mes)
        print(f"Mes {mes['anio']}-{mes['mes']:02d} (hasta el día {mes['hasta_dia']}): {estado_mes} | "
              f"importación {mes['importacion_mwh']} MWh, exportación {mes['exportacion_mwh']} MWh")
        cambios |= estado_mes != "sin cambios"
    except ErrorFormato as e:
        print(f"::warning::No se pudo leer la pestaña mensual de CENACE: {e}")

    try:
        if actualizar_huecos():
            print("Días sin publicar y cierres de mes: actualizados")
            cambios = True
    except Exception as e:
        print(f"::warning::No se pudieron calcular los días sin publicar: {e}")

    if not args.sin_mensual and not args.archivo:
        try:
            if actualizar_mensual(descargar(URL_INDICADORES, inseguro=args.inseguro)):
                print("Serie mensual oficial: actualizada")
                cambios = True
            else:
                print("Serie mensual oficial: sin cambios")
        except Exception as e:  # la serie mensual es complementaria; no detiene el robot
            print(f"  aviso: no se pudo actualizar la serie mensual ({e})", file=sys.stderr)

        # Hidrología de CELEC (otro repositorio, sin el problema de certificado de CENACE).
        try:
            if actualizar_hidrologia(descargar(URL_CELEC + "hidrologia_diaria_larga.csv"),
                                     descargar(URL_CELEC + "ccs_caudales_diarios.csv")):
                print("Hidrología CELEC: actualizada")
                cambios = True
            else:
                print("Hidrología CELEC: sin cambios")
        except Exception as e:
            print(f"::warning::No se pudo actualizar la hidrología de CELEC: {e}")

    if cambios:
        actualizar_meta()
    return 0


if __name__ == "__main__":
    sys.exit(main())
