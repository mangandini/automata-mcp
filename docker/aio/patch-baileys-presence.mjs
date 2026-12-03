// Patches Baileys' presence announcement in the all-in-one image, at build time.
// Run by docker/aio/Dockerfile with Evolution's own Node; see OPS.md.
//
// Baileys 7.0.0-rc.9, as Evolution 2.3.7 ships it, sends `<presence name=...>`
// from its `creds.update` listener on almost every credentials update (most carry
// no `me`, so the new name is `undefined` and differs from the stored one). A
// presence with no `type` means "available": WhatsApp treats the linked session
// as online and stops sending push notifications to the phone, whatever
// `alwaysOnline` says. After this patch it is sent only when the update carries a
// new name, and typed from `markOnlineOnConnect` (Evolution's `alwaysOnline`).
// Same two changes as Operational-Intelligence-Inc/evolution-api-reforged #83.
//
// It fails the build, never skips: unknown original, a replacement that does not
// match exactly once, an unexpected result, or any other copy of this code in
// the image. An Evolution tag that ships a different socket.js therefore fails
// here until someone has re-read it (or removed this patch).

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TARGET = '/evolution/node_modules/baileys/lib/Socket/socket.js'
// baileys@7.0.0-rc.9 lib/Socket/socket.js, identical in the image and the npm tarball.
const ORIGINAL_SHA256 = 'd7e121951ae786d39fb729e193816515869e6ca96babf386515b54de07ef7d61'
const PATCHED_SHA256 = '9c53b75753c4fe237e4b3deaa5e316d1abe62ee216d810fd62736dc83b86ee80'

const REPLACEMENTS = [
  {
    what: 'read markOnlineOnConnect in makeSocket',
    from: 'qrTimeout, makeSignalRepository } = config;',
    to: 'qrTimeout, makeSignalRepository, markOnlineOnConnect } = config;',
  },
  {
    what: 'send a typed presence, and only for a new name',
    from: `        // if name has just been received
        if (creds.me?.name !== name) {
            logger.debug({ name }, 'updated pushName');
            sendNode({
                tag: 'presence',
                attrs: { name: name }
            })`,
    to: `        // automata patch: only when this update carries a new name, and typed, so
        // the session is not announced as online (which mutes the phone's pushes).
        if (name && creds.me?.name !== name) {
            logger.debug({ name }, 'updated pushName');
            sendNode({
                tag: 'presence',
                attrs: { name, type: markOnlineOnConnect ? 'available' : 'unavailable' }
            })`,
  },
]

// A log message of the listener above: present in every copy of this code,
// whatever the package is called or wherever it was bundled.
const MARKER = 'error in sending presence update on name change'
const BAILEYS_SOCKET = /baileys[^/]*\/(?:.*\/)?Socket\/socket\.[cm]?js$/i
const SELF = fileURLToPath(import.meta.url)
const VIRTUAL = new Set(['/proc', '/sys', '/dev'])

function* scripts(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    // Symlinks are neither: what they point at is walked where it really is.
    if (entry.isDirectory()) {
      if (!VIRTUAL.has(path)) yield* scripts(path)
    }
    else if (entry.isFile() && /\.[cm]?js$/.test(entry.name) && path !== SELF) {
      yield path
    }
  }
}

function copiesInImage() {
  const found = []
  for (const path of scripts('/')) {
    if (BAILEYS_SOCKET.test(path) || readFileSync(path).includes(MARKER)) found.push(path)
  }
  return found
}

function fail(message) {
  console.error(`[patch-baileys-presence] ${message}`)
  process.exit(1)
}

const sha256 = text => createHash('sha256').update(text).digest('hex')
const occurrences = (text, part) => text.split(part).length - 1

const copies = copiesInImage()
if (copies.length !== 1 || copies[0] !== TARGET) {
  fail(`expected exactly one copy of Baileys' socket code, at ${TARGET}; found: ${copies.join(', ') || 'none'}`)
}

// Evolution must load the file being patched, not another build of the package.
const entry = createRequire('/evolution/dist/main.js').resolve('baileys')
if (join(dirname(entry), 'Socket/socket.js') !== TARGET) fail(`Evolution resolves baileys to ${entry}, not beside ${TARGET}`)

let source = readFileSync(TARGET, 'utf8')
if (sha256(source) !== ORIGINAL_SHA256) fail(`unexpected original ${TARGET}: sha256 ${sha256(source)}, expected ${ORIGINAL_SHA256}`)

for (const { what, from, to } of REPLACEMENTS) {
  const matches = occurrences(source, from)
  if (matches !== 1) fail(`"${what}": expected 1 match, found ${matches}`)
  source = source.replace(from, () => to)
}
writeFileSync(TARGET, source)

const written = readFileSync(TARGET, 'utf8')
for (const { what, from, to } of REPLACEMENTS) {
  if (occurrences(written, from) !== 0 || occurrences(written, to) !== 1) fail(`"${what}": not applied in the written file`)
}
if (sha256(written) !== PATCHED_SHA256) fail(`unexpected patched ${TARGET}: sha256 ${sha256(written)}, expected ${PATCHED_SHA256}`)

// A file that no longer parses or loads must not reach a running container.
const { makeSocket } = await import(pathToFileURL(TARGET).href)
if (typeof makeSocket !== 'function') fail(`${TARGET} loads but exports no makeSocket`)

console.log(`[patch-baileys-presence] patched ${TARGET} (sha256 ${PATCHED_SHA256})`)
process.exit(0)
