"""Visualize sensor logs with a 15-minute rolling average.

Produces 5 figures:
  1. all_sensors.png  -- every sensor overlaid, one panel per metric
  2-5. sensor<N>.png  -- one figure per series

A series is a PLACE (groupID) for a V4 export of sensorRecord, and a sensorID
for a v3.6 export of SensorLog. The CSV's columns say which; see load().

Usage:
    python plot_sensors.py                     # defaults: combined csv, 15min, ./plots
    python plot_sensors.py --window 30min
    python plot_sensors.py --csv "other.csv" --outdir figs --dpi 200
    python plot_sensors.py --sensors 1 2 --no-per-sensor   # just those two, one figure
"""

import argparse
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.dates as mdates
import matplotlib.pyplot as plt
import pandas as pd

import weather as wx

BASE = Path(__file__).resolve().parent
DEFAULT_CSV = BASE / "8-9-2026 sensorlog_combined.csv"

# metric column -> axis label
METRICS = {
    "temperature": "Temperature (C)",
    "humidity": "Humidity (%)",
    "VPD": "VPD (kPa)",
    "windspeed": "Wind speed (m/s)",
}

WIDTH = [16.0]  # figure width in inches, set from --width

# One fixed colour per series ID. Keyed off the ID itself rather than the order
# the series happen to be drawn in, so a series keeps its colour across every
# figure and every run -- `--sensors 2 3` draws 2 orange just like a full run
# does, and the per-sensor figure matches its line in the combined one.
#
# For V4 data the ID is the groupID, the same key the dashboard colours by
# (frontend/js/sensorColors.js), so a place is one colour in both and keeps it
# when the sensor there is swapped.
SENSOR_PALETTE = (
    "tab:blue", "tab:orange", "tab:green", "tab:red", "tab:purple",
    "tab:brown", "tab:pink", "tab:olive", "tab:cyan", "tab:gray",
)


def sensor_color(sid) -> str:
    """The colour for a series ID (groupID for V4 data, sensorID for v3.6).

    IDs 1..10 each get their own palette entry; higher IDs wrap round, so a new
    sensor still draws in a stable colour instead of falling through to
    matplotlib's per-axes cycle (which would recolour it whenever the set of
    plotted sensors changed).
    """
    return SENSOR_PALETTE[(int(sid) - 1) % len(SENSOR_PALETTE)]


# The column every series operation below groups by, whichever format was read.
SERIES = "seriesID"


def meta_file(meta_dir: Path, name: str) -> Path:
    """A lookup table export: the plain name inside `meta_dir` (Share/sensor.csv
    and friends), else the dated copy older runs kept beside this script."""
    plain = meta_dir / f"{name}.csv"
    return plain if plain.exists() else BASE / f"8-9-2026 {name}.csv"


def read_meta(path: Path):
    return pd.read_csv(path, na_values=["NULL"]) if path.exists() else None


def load(csv_path: Path, meta_dir: Path):
    """Read the log plus its lookup tables; return (dataframe, {seriesID: label}).

    Two export formats:

      V4    sensorRecord: recordID, groupID, datetime, ...
            labels from SensorGroup.csv + sensor.csv + location.csv
      v3.6  SensorLog: logID, sensorID, datetime, ...
            labels from sensor.csv + sensorType.csv + location.csv

    Either way the series column comes back as SERIES.
    """
    header = pd.read_csv(csv_path, nrows=0).columns
    v4 = "groupID" in header
    id_col, row_col = ("groupID", "recordID") if v4 else ("sensorID", "logID")

    df = pd.read_csv(
        csv_path,
        na_values=["NULL"],
        parse_dates=["datetime"],
        usecols=[row_col, id_col, "datetime", *METRICS],
    ).rename(columns={id_col: SERIES, row_col: "rowID"})
    df = df.sort_values([SERIES, "datetime", "rowID"]).reset_index(drop=True)

    word = "Place" if v4 else "Sensor"
    labels = {sid: f"{word} {sid}" for sid in sorted(df[SERIES].unique())}

    if v4:
        groups = read_meta(meta_file(meta_dir, "SensorGroup"))
        sensors = read_meta(meta_file(meta_dir, "sensor"))
        locations = read_meta(meta_file(meta_dir, "location"))
        if groups is not None and sensors is not None and locations is not None:
            # The sensor fitted at each place NOW; a place has one type for life.
            m = groups.merge(sensors[["sensorID", "type"]], on="sensorID", how="left")
            m = m.merge(locations[["locationID", "locationName"]], on="locationID", how="left")
            for row in m.itertuples():
                if row.groupID in labels:
                    labels[row.groupID] = f"Place {row.groupID} - {row.type} @ {row.locationName}"
    else:
        sensors = read_meta(meta_file(meta_dir, "sensor"))
        types = read_meta(meta_file(meta_dir, "sensorType"))
        locations = read_meta(meta_file(meta_dir, "location"))
        if sensors is not None and types is not None and locations is not None:
            m = sensors.merge(types, on="typeID", how="left")
            m = m.merge(locations, on="locationID", how="left")
            for row in m.itertuples():
                if row.sensorID in labels:
                    labels[row.sensorID] = f"Sensor {row.sensorID} - {row.sensorType} @ {row.locationName}"

    return df, labels


def rolling(group: pd.DataFrame, column: str, window: str) -> pd.Series:
    """Time-based rolling mean, so gaps in the log do not distort the average."""
    s = group.set_index("datetime")[column].dropna()
    if s.empty:
        return s
    return s.rolling(window, min_periods=1).mean()


def active_metrics(df: pd.DataFrame) -> list[str]:
    """Keep only metrics that actually carry data in this slice."""
    return [m for m in METRICS if m in df.columns and df[m].notna().any()]


def style_axis(ax, ylabel: str, is_last: bool, tick_hours: int, span: tuple,
               wet=(), ylim=None) -> None:
    ax.set_ylabel(ylabel)
    wx.shade(ax, wet)
    # a fixed range, so the same metric is drawn at the same scale on every
    # figure and two of them can be compared by eye
    if ylim:
        ax.set_ylim(*ylim)

    # labelled tick every `tick_hours`, unlabelled minor tick halfway between
    ax.xaxis.set_major_locator(mdates.HourLocator(byhour=range(0, 24, tick_hours)))
    if tick_hours <= 1:
        ax.xaxis.set_minor_locator(mdates.MinuteLocator(byminute=(30,)))
    else:
        ax.xaxis.set_minor_locator(mdates.HourLocator(byhour=range(0, 24, tick_hours // 2)))
    ax.grid(True, which="major", alpha=0.35)
    ax.grid(True, which="minor", alpha=0.15, ls=":")

    # a heavier line at each midnight makes the days easy to count.
    # span comes from the data, not from get_xlim(): the axes are shared, so
    # reading the limits back would let each axvline widen them for the next panel.
    start, end = span
    for day in pd.date_range(start.ceil("D"), end.floor("D"), freq="D"):
        ax.axvline(day, color="0.35", lw=0.9, alpha=0.6)
    ax.set_xlim(start, end)

    if is_last:
        # a single-day figure carries its date in the title, so the ticks only
        # need the clock time
        single_day = (end - start) <= pd.Timedelta(hours=36)
        ax.xaxis.set_major_formatter(mdates.DateFormatter("%H:%M" if single_day
                                                          else "%m-%d\n%H:%M"))
        ax.set_xlabel("time" if single_day else "datetime")
        ax.tick_params(axis="x", labelsize=8)
    else:
        ax.tick_params(labelbottom=False)


def add_reference(ax, metric, weather, span, weather_metrics):
    """Overlay the hourly outside value from the weather record."""
    if metric not in weather_metrics:
        return False
    s, label = wx.series(weather, metric, span)
    if s is None:
        return False
    ax.plot(s.index, s.values, lw=1.3, ls="--", color="0.25", marker="o", ms=2.5,
            zorder=3, label=label)
    return True


def plot_all(df: pd.DataFrame, labels: dict, window: str, outdir: Path, dpi: int,
             tick_hours: int, wet=(), span=None, suffix="", stem="all_sensors",
             weather=None, weather_metrics=(), group_label="All sensors",
             ylims=None) -> Path:
    metrics = active_metrics(df)
    span = span or (df["datetime"].min(), df["datetime"].max())
    fig, axes = plt.subplots(len(metrics), 1, figsize=(WIDTH[0], 3.2 * len(metrics)), sharex=True)
    axes = [axes] if len(metrics) == 1 else list(axes)

    used_ref = set()
    for ax, metric in zip(axes, metrics):
        for sid, group in df.groupby(SERIES):
            avg = rolling(group, metric, window)
            if avg.empty:
                continue
            ax.plot(avg.index, avg.values, lw=1.2,
                    color=sensor_color(sid), label=labels[sid])
        if add_reference(ax, metric, weather, span, weather_metrics):
            used_ref.add(metric)
        style_axis(ax, METRICS[metric], ax is axes[-1], tick_hours, span, wet,
                   (ylims or {}).get(metric))

    # legend above the axes so it never sits on top of the data
    handles, legend_labels = [], []
    for ax in axes:                       # a reference line may sit on any panel
        for handle, name in zip(*ax.get_legend_handles_labels()):
            if name not in legend_labels:
                handles.append(handle)
                legend_labels.append(name)
    for patch in wx.legend_handles(wet):
        handles.append(patch)
        legend_labels.append(patch.get_label())
    # wrap the legend once it grows past a row's worth of entries, and give
    # the extra rows room so they do not sit on the top panel
    ncol = min(len(handles), 5)
    rows = -(-len(handles) // ncol)
    fig.legend(handles, legend_labels, loc="upper center", ncol=ncol,
               fontsize=9, frameon=False, bbox_to_anchor=(0.5, 0.965))
    fig.suptitle(f"{group_label} - {window} rolling average{suffix}", fontsize=14)
    fig.tight_layout(rect=(0, 0.035, 1, 0.95 - 0.035 * rows))
    fig.text(0.5, 0.012, wx.credit(used_ref), ha="center", fontsize=7, color="0.35")
    path = outdir / f"{stem}.png"
    fig.savefig(path, dpi=dpi)
    plt.close(fig)
    return path


def plot_one(df: pd.DataFrame, sid: int, label: str, window: str, outdir: Path, dpi: int,
             tick_hours: int, wet=(), span=None, suffix="", stem=None,
             weather=None, weather_metrics=(), ylims=None) -> Path:
    metrics = active_metrics(df)
    span = span or (df["datetime"].min(), df["datetime"].max())
    fig, axes = plt.subplots(len(metrics), 1, figsize=(WIDTH[0], 3.2 * len(metrics)), sharex=True)
    axes = [axes] if len(metrics) == 1 else list(axes)

    used_ref = set()
    for ax, metric in zip(axes, metrics):
        raw = df.set_index("datetime")[metric].dropna()
        ax.plot(raw.index, raw.values, lw=0.4, alpha=0.25, color="gray", label="raw (5 s)")
        avg = rolling(df, metric, window)
        ax.plot(avg.index, avg.values, lw=1.4,
                color=sensor_color(sid), label=f"{window} rolling avg")
        if add_reference(ax, metric, weather, span, weather_metrics):
            used_ref.add(metric)
        handles = ax.get_legend_handles_labels()[0]
        ax.legend(handles=(handles + wx.legend_handles(wet)) if ax is axes[0] else handles,
                  loc="upper left", fontsize=8, ncol=2)
        style_axis(ax, METRICS[metric], ax is axes[-1], tick_hours, span, wet,
                   (ylims or {}).get(metric))

    fig.suptitle(f"{label} - {window} rolling average{suffix}", fontsize=14)
    fig.tight_layout(rect=(0, 0.045, 1, 1))
    fig.text(0.5, 0.015, wx.credit(used_ref), ha="center", fontsize=7, color="0.35")
    path = outdir / f"{stem or f'sensor{sid}'}.png"
    fig.savefig(path, dpi=dpi)
    plt.close(fig)
    return path


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--csv", type=Path, default=DEFAULT_CSV, help="combined sensor log")
    p.add_argument("--window", default="15min", help="rolling window, pandas offset (default 15min)")
    p.add_argument("--outdir", type=Path, default=BASE / "plots", help="where PNGs are written")
    p.add_argument("--dpi", type=int, default=150)
    p.add_argument("--weather", dest="weather", action="store_true", default=True,
                   help="shade rain periods from the Salaya weather history (default)")
    p.add_argument("--no-weather", dest="weather", action="store_false",
                   help="plot without the weather shading")
    p.add_argument("--weather-csv", type=Path, default=wx.DEFAULT_WEATHER_CSV)
    p.add_argument("--weather-lines", nargs="*", default=["temperature"],
                   choices=["temperature", "humidity"], metavar="METRIC",
                   help="overlay the hourly outside value on these panels "
                        "(default: temperature; pass none to disable)")
    p.add_argument("--tick-hours", type=int, default=6,
                   help="hours between labelled x-axis ticks (default 6)")
    p.add_argument("--daily-tick-hours", type=int, default=1,
                   help="same, for the per-day figures (default 1)")
    p.add_argument("--width", type=float, default=16.0, help="figure width in inches")
    p.add_argument("--start", help="first day to plot, YYYY-MM-DD (from 00:00:00)")
    p.add_argument("--end", help="last day to plot, YYYY-MM-DD (through 23:59:59)")
    p.add_argument("--per-day", action="store_true",
                   help="also write one figure per calendar day, for all sensors "
                        "together and for each sensor on its own")
    p.add_argument("--exclude", nargs="*", default=[], metavar="COLUMN",
                   help="metrics to leave out, e.g. --exclude windspeed")
    p.add_argument("--sensors", nargs="*", type=int, default=None, metavar="ID",
                   help="plot only these series IDs (groupIDs for V4 data), "
                        "e.g. --sensors 1 2 (default: all)")
    p.add_argument("--per-sensor", dest="per_sensor", action="store_true", default=True,
                   help="also write one figure per sensor (default)")
    p.add_argument("--no-per-sensor", dest="per_sensor", action="store_false",
                   help="write only the combined figure")
    p.add_argument("--ylim", nargs=3, action="append", default=[],
                   metavar=("METRIC", "LO", "HI"),
                   help="pin a metric's y-axis, repeatable: "
                        "--ylim temperature 22 36 --ylim humidity 50 100. "
                        "Use it to give two figures the same scale.")
    p.add_argument("--meta", type=Path, default=BASE / "Share",
                   help="folder holding the lookup exports used for the legend labels: "
                        "SensorGroup.csv, sensor.csv and location.csv for V4 data, "
                        "sensor.csv, sensorType.csv and location.csv for v3.6 "
                        "(default Share/)")
    args = p.parse_args()
    WIDTH[0] = args.width

    ylims = {}
    for metric, lo, hi in args.ylim:
        if metric not in METRICS:
            raise SystemExit(f"--ylim: unknown metric {metric!r}; "
                             f"choose from {', '.join(METRICS)}")
        ylims[metric] = (float(lo), float(hi))

    args.outdir.mkdir(parents=True, exist_ok=True)
    df, labels = load(args.csv, args.meta)
    print(f"loaded {len(df):,} rows  {df['datetime'].min()} -> {df['datetime'].max()}")

    if args.sensors:
        missing = sorted(set(args.sensors) - set(labels))
        if missing:
            raise SystemExit(f"series {missing} not in {args.csv.name}")
        df = df[df[SERIES].isin(args.sensors)]
        print(f"  keeping sensors {', '.join(str(s) for s in sorted(args.sensors))}")

    if args.exclude:
        df = df.drop(columns=[c for c in args.exclude if c in df.columns])
        print(f"  excluding {', '.join(args.exclude)}")

    # the requested window drives the axis limits, not the data: a day whose
    # logging starts late still gets a full 00:00:00-00:00:00 axis, closing on
    # the following midnight so the last tick sits at the right edge
    start = (pd.Timestamp(args.start) if args.start else df["datetime"].min())
    end = (pd.Timestamp(args.end) + pd.Timedelta(days=1)
           if args.end else df["datetime"].max())
    df = df[(df["datetime"] >= start) & (df["datetime"] <= end)]
    if df.empty:
        raise SystemExit(f"no rows between {start} and {end}")
    span = (start, end)
    print(f"  plotting {len(df):,} rows over {start} -> {end}")

    wet, weather = (), None
    if args.weather:
        weather = wx.load(args.weather_csv, span)
        wet = wx.spans(weather, span)
        print(f"  weather: {len(wet)} wet blocks shaded from {args.weather_csv.name}")
        if args.weather_lines and weather is not None:
            print(f"  weather: outside {', '.join(args.weather_lines)} overlaid")
    lines = tuple(args.weather_lines)

    # one subfolder per kind of figure, so a rerun refills the same structure
    dirs = {
        "range_all": args.outdir / "1_all-sensors_full-range",
        "range_one": args.outdir / "2_per-sensor_full-range",
        "daily_all": args.outdir / "3_all-sensors_daily",
        "daily_one": args.outdir / "4_per-sensor_daily",
    }
    for key, d in dirs.items():
        if not args.per_sensor and key.endswith("_one"):
            continue
        if args.per_day or key.startswith("range"):
            d.mkdir(parents=True, exist_ok=True)

    # `end` is the closing midnight, so the last day actually plotted is the
    # instant before it -- that is what names the files and the titles
    last = (end - pd.Timedelta(seconds=1)).normalize()
    tag = f"{start:%Y-%m-%d}_{last:%Y-%m-%d}"
    range_suffix = f"  ({start:%d %b} - {last:%d %b %Y})"

    # a run restricted to some sensors gets its own stem and title, so the two
    # figure sets can sit in the same folder without one overwriting the other
    kept = sorted(df[SERIES].unique())
    if args.sensors:
        stem_prefix = "sensors" + "-".join(str(s) for s in kept)
        group_name = "Sensors " + " + ".join(str(s) for s in kept)
    else:
        stem_prefix, group_name = "all_sensors", "All sensors"

    written = [plot_all(df, labels, args.window, dirs["range_all"], args.dpi, args.tick_hours,
                        wet, span, range_suffix, f"{stem_prefix}_{tag}", weather, lines,
                        group_name, ylims)]
    if args.per_sensor:
        for sid, group in df.groupby(SERIES):
            written.append(plot_one(group, sid, labels[sid], args.window, dirs["range_one"],
                                    args.dpi, args.tick_hours, wet, span, range_suffix,
                                    f"sensor{sid}_{tag}", weather, lines, ylims))

    if args.per_day:
        # end is the closing midnight, so the last day starts one step earlier
        for day in pd.date_range(start.normalize(), end.normalize() - pd.Timedelta(days=1),
                                 freq="D"):
            day_end = day + pd.Timedelta(days=1)
            day_span = (day, day_end)
            day_df = df[(df["datetime"] >= day) & (df["datetime"] <= day_end)]
            if day_df.empty:
                continue
            day_wet = wx.spans(wx.load(args.weather_csv, day_span), day_span) if args.weather else ()
            stamp = f"{day:%Y-%m-%d}"
            written.append(plot_all(day_df, labels, args.window, dirs["daily_all"], args.dpi,
                                    args.daily_tick_hours, day_wet, day_span,
                                    f"  ({day:%d %b %Y})", f"{stem_prefix}_{stamp}",
                                    weather, lines, group_name, ylims))
            if args.per_sensor:
                for sid, group in day_df.groupby(SERIES):
                    written.append(plot_one(group, sid, labels[sid], args.window,
                                            dirs["daily_one"], args.dpi, args.daily_tick_hours,
                                            day_wet, day_span, f"  ({day:%d %b %Y})",
                                            f"sensor{sid}_{stamp}", weather, lines, ylims))

    for path in written:
        print("wrote", path.relative_to(args.outdir))
    print(f"{len(written)} figures in {args.outdir}")


if __name__ == "__main__":
    main()
