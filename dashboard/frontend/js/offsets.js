// =====================
// The Sensor offsets page: one row per sensor fitted at a place now
// =====================
// api(), apiPost(), toNumber() and sensorListOf() come from common.js. The
// limits are the server's and arrive with GET /api/sensors.
//
// The server adds the offset when it SAVES a reading, so a change shows on the
// charts from the next upload on and the line before it stays as it was.

// Which boxes a sensor gets. Wind only where there is wind.
const OFFSET_FIELDS = [
  { field: "tempOffset", step: 0.1, unit: "°C" },
  { field: "humidityOffset", step: 0.1, unit: "%" },
  { field: "windspeedOffset", step: 0.1, unit: "m/s", only: "C5A" },
  { field: "windDirOffset", step: 1, unit: "°", only: "C5A" }
]

function offsetRow(sensor, name, limits) {
  const row = document.createElement("tr")
  row.dataset.sensorId = sensor.sensorID

  // textContent throughout: the location is whatever was typed on a Pi.
  const nameCell = row.insertCell()
  nameCell.textContent = name

  // In full, to be copied back into a config file that lost its UID line.
  const uid = document.createElement("div")
  uid.className = "muted"
  uid.textContent = sensor.sensorUUID ? `UID: ${sensor.sensorUUID}` : "no UID yet"
  nameCell.appendChild(uid)

  const inputs = []

  OFFSET_FIELDS.forEach(({ field, step, unit, only }) => {
    const cell = row.insertCell()
    if (only && sensor.sensorType !== only) {
      cell.textContent = "-"
      return
    }

    const input = document.createElement("input")
    input.type = "number"
    input.step = step
    input.min = -limits[field]
    input.max = limits[field]
    input.size = 5
    input.name = field
    input.setAttribute("aria-label", `${name} ${field}`)
    // defaultValue is the saved one; isEdited() compares with it.
    input.defaultValue = sensor[field]
    cell.append(input, ` ${unit}`)
    inputs.push(input)
  })

  const changed = row.insertCell()
  changed.textContent = sensor.offsetAppliedAtMs
    ? new Date(sensor.offsetAppliedAtMs).toLocaleString() : "never"
  changed.title = sensor.notes || ""

  const button = document.createElement("button")
  button.textContent = "Save"
  button.onclick = () => saveOffset(sensor.sensorID, name, inputs, button)
  row.insertCell().appendChild(button)

  return row
}

async function saveOffset(sensorID, name, inputs, button) {
  const note = document.getElementById("offsetNote")
  const payload = { sensorID }

  // An empty box is 0: no correction. A browser also reports text it cannot
  // read as "", which must not quietly become 0.
  for (const input of inputs) {
    if (input.validity.badInput) {
      note.textContent = `${name}: not a number`
      return
    }
    payload[input.name] = toNumber(input.value) ?? 0
  }

  button.disabled = true

  try {
    const saved = await apiPost(`/sensorOffset`, payload)
    note.textContent = saved.changed
      ? `${name}: saved, used for readings saved from now on`
      : `${name}: nothing changed`
    inputs.forEach(input => { input.defaultValue = input.value = saved[input.name] })
    await loadOffsets()
  } catch (err) {
    note.textContent = `${name}: not saved - ${err.message}`
  } finally {
    button.disabled = false
  }
}

function isEdited(row) {
  return [...row.querySelectorAll("input")]
    .some(i => i.validity.badInput || i.value !== i.defaultValue)
}

async function loadOffsets() {
  const tbody = document.querySelector("#offsetTable tbody")
  const note = document.getElementById("offsetNote")

  try {
    const { sensors, limits } = await api(`/sensors`)
    const names = new Map(sensorListOf(sensors).map(s => [s.groupID, s.name]))

    // Saving one row must not throw away what is typed in another.
    const kept = new Map([...tbody.rows].filter(isEdited)
      .map(r => [Number(r.dataset.sensorId), r]))

    tbody.replaceChildren(...sensors.map(s =>
      kept.get(s.sensorID) || offsetRow(s, names.get(s.groupID), limits)))
  } catch (err) {
    if (!tbody.rows.length) note.textContent = "sensor offsets unavailable"
  }
}

loadOffsets()

// For a sensor that has just appeared. Not while the table is in use: redrawing
// would take the cursor out of the box somebody is typing in.
setInterval(() => {
  const table = document.getElementById("offsetTable")
  if (!table.contains(document.activeElement)) loadOffsets()
}, 30000)
