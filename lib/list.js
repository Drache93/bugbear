class LabeledList {
  constructor() {
    this._items = []
    // Log entries at or below this list, kept by whoever fills it
    this.entries = 0
  }
  push(label, value) {
    this._items.push({ label, value })
  }
  get length() {
    return this._items.length
  }
}

module.exports = LabeledList
