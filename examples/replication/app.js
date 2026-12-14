// A toy replicator with a real-shaped bug, used by the README demos.
//
// A writer has 5 blocks. Bob downloads them one at a time over a connection.
// After block 2 the connection drops and Bob reconnects, asking for the rest.
// Run it and Bob ends up with more blocks than the writer has: why? The two
// __bugbear probes below say:
//
//   bugbear run -- node examples/replication/app.js
//   bugbear query --scope replicate --run latest
require('bugbear')
const BLOCKS = ['genesis', 'alice', 'bob', 'carol', 'dave']

class Writer {
  // Sends blocks from `from` onwards, one every 10ms, while the connection is open
  serve(conn, from, onblock) {
    let i = from
    const tick = () => {
      if (!conn.open || i >= BLOCKS.length) return
      onblock(i, BLOCKS[i])
      i++
      setTimeout(tick, 10)
    }
    setTimeout(tick, 10)
  }
}

class Reader {
  constructor(name, writer) {
    this.name = name
    this.writer = writer
    this.blocks = []
    this.conn = null
    this.conns = 0
  }

  connect() {
    const conn = { id: ++this.conns, open: true }
    this.conn = conn
    __bugbear(['swarm', this.name])({ event: 'connect', conn: conn.id, have: this.blocks.length })
    this.writer.serve(conn, this.blocks.length, (i, block) => this.onblock(conn, i, block))
    return conn
  }

  reconnect() {
    // The bug: the old connection is never closed, so it keeps sending too
    this.connect()
  }

  onblock(conn, i, block) {
    __bugbear(['replicate', this.name])({ conn: conn.id, i, block, have: this.blocks.length })
    this.blocks.push(block)
    if (this.blocks.length === 2) setTimeout(() => this.reconnect(), 5)
  }
}

const bob = new Reader('bob', new Writer())
bob.connect()

setTimeout(() => {
  console.log(`bob has ${bob.blocks.length} blocks, the writer has ${BLOCKS.length}`)
}, 200)
