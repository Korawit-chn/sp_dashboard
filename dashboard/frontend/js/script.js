// =====================
// Temperature / Humidity / VPD charts
//
// The three charts are one chart built three times. SERIES is the only thing
// that differs between them, so a fourth chart is a row in that table plus a
// <canvas> in index.html - not another 60 lines.
//
// API, getSelectedSensors(), sensorListOf(), renderSensorCheckboxes(),
// renderTimeControls(), currentTimeQuery(), startPolling() and api() come from
// common.js; sensorColor() from sensorColors.js.
// =====================

const SERIES = [
  { canvas: "tempChart", field: "temperature", label: "Temp (C)" },
  { canvas: "humiChart", field: "humidity",    label: "Humidity (%)" },
  { canvas: "VPDChart",  field: "VPD",         label: "VPD (kPa)" }
]

// canvas id -> Chart instance. These used to be three implicit globals created
// by assignment inside the build functions, which worked only because this file
// is not in strict mode.
const charts = {}

let allData = []

// The groupIDs the checkbox list was last built for. It used to be a boolean -
// built once, never again - which was fine when the window was a hardcoded two
// hours. With a time picker, widening the range can bring in a sensor that was
// not reporting during the old one, and it has to appear in the list.
let sensorKey = null

// groupID -> display name. Refreshed with the data so a sensor that is renamed
// or relocated picks the new label up, and so updateCharts() does not rescan
// every row to find one name three times a refresh.
let sensorNames = new Map()

// Rolling average, in minutes. 0 is off.
//
// Off on every page load, and deliberately NOT remembered between visits:
// nobody should open the dashboard and read smoothed numbers without having
// chosen to. Design: docs/plans/rollingAveragePlan.md.
const AVERAGE_OPTIONS = [
  { minutes: 0,  label: "Off" },
  { minutes: 1,  label: "1 min" },
  { minutes: 5,  label: "5 min" },
  { minutes: 15, label: "15 min" },
  { minutes: 30, label: "30 min" },
  { minutes: 60, label: "1 h" }
]

let averageMinutes = 0

// The longest window the number box accepts. Past a day the line is close to
// flat even on the 7-day range, so a bigger number is far more likely a typo
// (hours typed as minutes) than something anyone wants to look at.
const MAX_AVERAGE_MINUTES = 1440


// =====================
// Load data
// =====================
async function loadData() {
  try {
    const rows = await api(`/logs${currentTimeQuery()}`)
    allData = rows.map(d => ({ ...d, sensorName: sensorNameOf(d) }))
    sensorNames = new Map(sensorListOf(allData).map(s => [s.groupID, s.name]))
  } catch (err) {
    console.error("logs unavailable:", err.message)
    return
  }

  const sensors = sensorListOf(allData)
  const key = sensors.map(s => s.groupID).join(",")

  // Only when the SET changes - rebuilding this on every poll would fight the
  // user for the checkbox they are in the middle of clicking.
  if (key !== sensorKey) {
    sensorKey = key
    createSensorCheckboxes(sensors)
  }

  if (!charts.tempChart) buildCharts()

  updateCharts()
}


// =====================
// Create sensor toggles
// =====================
function createSensorCheckboxes(sensors) {
  renderSensorCheckboxes(
    document.getElementById("checkboxes"),
    sensors,
    updateCharts
  )
}


// =====================
// Build charts once
// =====================
function buildCharts() {
  SERIES.forEach(series => {
    charts[series.canvas] = new Chart(document.getElementById(series.canvas), {
      type: "line",
      data: { datasets: [] },
      options: {
        animation: false,
        responsive: true,
        interaction: {
          mode: "nearest",
          intersect: false
        },
        scales: {
          x: {
            type: "time",
            time: { unit: "minute" }
          },
          y: {
            title: {
              display: true,
              text: series.label
            }
          }
        }
      }
    })
  })
}


// =====================
// Rolling average
//
// TRAILING and BY TIME. Each point is the mean of the readings in the
// `windowMs` up to and including it:
//
//   * By time, not by count, because the sampling period is changed from this
//     same page - "the last 10 readings" would be 50 s at 5 s and 10 minutes at
//     60 s. Five minutes is five minutes at any period.
//   * Trailing, not centred, because the newest point on a live chart has no
//     readings after it. A centred window would either stop short of now or
//     reshape the right-hand edge on every refresh.
//
// A window only ever holds readings inside it, so the first point after a Pi
// was offline averages readings from after the gap, never stale ones from
// before it.
//
// `points` must be in time order, which /api/logs guarantees (ORDER BY
// datetime) and the per-place filter preserves. One pass: `first` only moves
// forward, so this is linear even over a 168 h window.
// =====================
function rollingAverage(points, windowMs) {
  const out = []
  let first = 0
  let sum = 0

  for (let i = 0; i < points.length; i++) {
    const t = points[i].x.getTime()
    sum += points[i].y

    while (points[first].x.getTime() <= t - windowMs) {
      sum -= points[first].y
      first += 1
    }

    out.push({ x: points[i].x, y: sum / (i - first + 1) })
  }

  return out
}

// The dropdown and the number box are two ways to set ONE value,
// averageMinutes. The dropdown is shortcuts: picking one fills the box. Typing
// a value that is not a shortcut shows "Custom" in the dropdown. 0 or an empty
// box is Off.
function renderAverageControls(container, onChange) {
  container.innerHTML = ""

  const select = document.createElement("select")
  AVERAGE_OPTIONS.forEach(o => select.add(new Option(o.label, String(o.minutes))))
  // Not pickable: it only says "the box holds something else".
  const custom = new Option("Custom", "custom")
  custom.disabled = true
  select.add(custom)

  const input = document.createElement("input")
  input.type = "number"
  input.min = "0"
  input.max = String(MAX_AVERAGE_MINUTES)
  input.step = "any"
  input.size = 6
  input.style.width = "6em"

  const label = document.createElement("label")
  label.append("Rolling average: ", select, " ", input, " minutes")

  const note = document.createElement("span")
  note.className = "muted"

  const status = document.createElement("span")
  status.className = "muted"

  // Make both controls show averageMinutes.
  const show = () => {
    const preset = AVERAGE_OPTIONS.some(o => o.minutes === averageMinutes)
    select.value = preset ? String(averageMinutes) : "custom"
    input.value = averageMinutes ? String(averageMinutes) : ""
    input.placeholder = "off"

    status.textContent = averageMinutes
      ? ` every line is redrawn as the mean of that place's readings in the ` +
        `${averageLabel()} before each point`
      : ""
  }

  const apply = minutes => {
    note.textContent = ""

    if (minutes === averageMinutes) {
      show()
      return
    }

    averageMinutes = minutes
    show()
    onChange()
  }

  select.addEventListener("change", () => apply(Number(select.value)))

  // On "change" - Enter, or leaving the box - not on every keystroke, so the
  // charts do not redraw at 1 and again at 15 while "15" is being typed.
  input.addEventListener("change", () => {
    const text = input.value.trim()

    // A number input reports "" for anything it cannot parse, so empty is
    // either a cleared box (Off) or garbage. validity tells them apart.
    if (text === "" && !input.validity.badInput) {
      apply(0)
      return
    }

    const minutes = Number(text)

    if (text === "" || !Number.isFinite(minutes) || minutes < 0 ||
        minutes > MAX_AVERAGE_MINUTES) {
      show()     // put the box back to the value still in force
      note.textContent = ` enter 0 to ${MAX_AVERAGE_MINUTES} minutes (0 is off) - ` +
        `kept ${averageMinutes ? averageLabel() : "off"}`
      return
    }

    apply(minutes)
  })

  container.append(label, note, status)
  show()
}

function averageLabel() {
  const option = AVERAGE_OPTIONS.find(o => o.minutes === averageMinutes)
  return option ? option.label : `${averageMinutes} min`
}


// =====================
// Update datasets
// =====================
function updateCharts() {
  // Read the checkboxes once for all three charts, not once per chart.
  const selectedSensors = getSelectedSensors()
  const windowMs = averageMinutes * 60 * 1000

  SERIES.forEach(series => {
    const chart = charts[series.canvas]
    if (!chart) return

    const lines = []

    selectedSensors.forEach(groupID => {
      // The colour comes from the ID, so it is the same on all three panels -
      // place 3's temperature, humidity and VPD all draw green. It is the
      // place that identifies a line; the y-axis already says which metric
      // the panel shows. Do NOT vary it by metric.
      const color = sensorColor(groupID)
      const name = sensorNames.get(groupID) || `place ${groupID}`

      // Number(): DECIMAL columns can arrive as strings, and the average adds
      // them up. Chart.js parsed them either way; a running sum would not.
      const points = allData
        .filter(d => Number(d.groupID) === groupID && d[series.field] !== null)
        .map(d => ({ x: new Date(d.datetime), y: Number(d[series.field]) }))

      // With the average on, the line IS the average: the raw readings are
      // not drawn at all, so the whole chart is replotted, not overlaid.
      lines.push({
        groupID,
        label: windowMs ? `${name} (${averageLabel()} avg)` : name,
        data: windowMs ? rollingAverage(points, windowMs) : points,
        // Both, not just borderColor: Chart.js fills the points from its own
        // default cycle otherwise. Setting both also makes the built-in legend
        // swatch right for free.
        borderColor: color,
        backgroundColor: color,
        pointBackgroundColor: color,
        fill: false
      })
    })

    chart.data.datasets = lines
    chart.update()
  })
}


// =====================
// Start
//
// The config call comes first: renderTimeControls() reads maxLogHours from it
// to decide which presets it can offer, and startPolling() reads the window to
// decide how often to reload. loadServerConfig() falls back to the built-in
// defaults on its own if the call fails, so this cannot leave the page blank.
// =====================
async function start() {
  await loadServerConfig()

  renderTimeControls(
    document.getElementById("timeControls"),
    () => {
      // The sensor set is window-dependent, so a new range rebuilds the list.
      sensorKey = null
      startPolling(loadData)
    }
  )

  // Redraws from the rows already loaded - no new request.
  renderAverageControls(document.getElementById("averageControls"), updateCharts)

  startPolling(loadData)
}

start()
