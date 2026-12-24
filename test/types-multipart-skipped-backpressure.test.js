'use strict'

const stream = require('stream')
const { test } = require('tap')
const Busboy = require('..')

// stream.getDefaultHighWaterMark is not available on older Node versions.
const hwm = typeof stream.getDefaultHighWaterMark === 'function'
  ? stream.getDefaultHighWaterMark(false)
  : 16384

function body (header, size) {
  return Buffer.concat([
    Buffer.from('--b\r\n' + header + '\r\n\r\n'),
    Buffer.alloc(size, 97),
    Buffer.from('\r\n--b--\r\n')
  ])
}

async function parse (header, size, limits, separateWrite = false) {
  const busboy = new Busboy({
    headers: { 'content-type': 'multipart/form-data; boundary=b' },
    limits
  })
  const events = []
  const finished = new Promise((resolve, reject) => {
    busboy.once('finish', () => {
      events.push('finish')
      resolve()
    })
    busboy.once('error', reject)
  })
  const timeout = setTimeout(() => busboy.destroy(new Error('multipart parser did not finish')), 2000)

  try {
    if (separateWrite) {
      busboy.write(body(header, size), () => events.push('write callback'))
      busboy.end()
    } else {
      busboy.end(body(header, size), () => events.push('end callback'))
    }
    await finished
    // The writable callback and finish may occur in different ticks.
    await new Promise(resolve => setImmediate(resolve))
    // Node 14 runs the end() callback after 'finish', later versions before it.
    return events.slice().sort()
  } finally {
    clearTimeout(timeout)
  }
}

test('a skipped last part releases backpressure at the buffer boundary', async (t) => {
  const cases = [
    ['invalid disposition', 'Content-Disposition: attachment'],
    ['missing disposition', 'Content-Type: text/plain'],
    ['files limit', 'Content-Disposition: form-data; name="f"; filename="f.txt"', { files: 0 }],
    ['fields limit', 'Content-Disposition: form-data; name="f"', { fields: 0 }],
    ['parts limit', 'Content-Disposition: form-data; name="f"', { parts: 0 }]
  ]

  for (const [name, header, limits] of cases) {
    await t.test(name, async (t) => {
      t.strictSame(await parse(header, hwm - 1, limits), ['end callback', 'finish'].sort())
      t.strictSame(await parse(header, hwm, limits), ['end callback', 'finish'].sort())
      t.strictSame(await parse(header, hwm + 1, limits), ['end callback', 'finish'].sort())
    })
  }

  await t.test('an explicit write also releases its callback', async (t) => {
    t.strictSame(
      await parse('Content-Disposition: attachment', hwm, undefined, true),
      ['write callback', 'finish'].sort()
    )
  })

  // A consumed field never pauses Dicer, so this case does not exercise the
  // fix. On Node < 20 a single write of >= highWaterMark bytes ending in a
  // consumed field stalls on Writable 'drain' ordering in this release,
  // independently of this fix, so the check only runs on Node >= 20.
  const nodeMajor = Number(process.versions.node.split('.')[0])
  await t.test('a consumed part still finishes', { skip: nodeMajor < 20 && 'drain ordering differs on Node < 20' }, async (t) => {
    t.strictSame(
      await parse('Content-Disposition: form-data; name="f"', hwm),
      ['end callback', 'finish'].sort()
    )
  })
})
