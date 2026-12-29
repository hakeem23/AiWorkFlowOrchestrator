// Puts the app for Macs with an Apple chip together on any computer: "npm run zip:mac".
// It takes the official Electron for macOS and only changes what is ours: the name, the icon, Info.plist and the app itself.
// Only a Mac can sign the result, so the person does that once with one command (see README.md).
// Files are moved from one zip to the other without unpacking them, because Windows cannot make the links inside of them.
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import asar from '@electron/asar'
import { downloadArtifact } from '@electron/get'
import plist from 'plist'
import { parse } from 'yaml'

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))
const [pkg, build, electron, checksums] = await Promise.all([
  readJson('package.json'),
  readFile('electron-builder.yml', 'utf8').then(parse),
  readJson('node_modules/electron/package.json'),
  readJson('node_modules/electron/checksums.json')
])
const name = pkg.productName
const APP = `${name}.app/Contents/`

/** Every entry of a zip, with its content still packed. */
function unzip(zip) {
  let at = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'))
  const count = zip.readUInt16LE(at + 10)
  at = zip.readUInt32LE(at + 16)
  return Array.from({ length: count }, () => {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('This zip file is damaged.')
    const [nameSize, extraSize, noteSize] = [28, 30, 32].map((o) => zip.readUInt16LE(at + o))
    const [crc, packed, size] = [16, 20, 24].map((o) => zip.readUInt32LE(at + o))
    const local = zip.readUInt32LE(at + 42)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const entry = {
      path: zip.toString('utf8', at + 46, at + 46 + nameSize),
      method: zip.readUInt16LE(at + 10),
      mode: zip.readUInt32LE(at + 38) >>> 16,
      crc,
      size,
      data: zip.subarray(start, start + packed)
    }
    at += 46 + nameSize + extraSize + noteSize
    return entry
  })
}

const text = (entry) => (entry.method ? inflateRawSync(entry.data) : entry.data).toString('utf8')
const file = (path, content) => ({ path, method: 8, mode: 0o100644, crc: crc32(content), size: content.length, data: deflateRawSync(content) })

function zipped(entries) {
  const [files, list] = [[], []]
  let at = 0
  for (const { path, method, mode, crc, size, data } of entries) {
    const label = Buffer.from(path)
    const facts = Buffer.alloc(26)
    facts.writeUInt16LE(20, 0)
    facts.writeUInt16LE(0x800, 2) // The names are UTF-8.
    facts.writeUInt16LE(method, 4)
    facts.writeUInt16LE(0x21, 8) // The first of January 1980: the same input always gives the same file.
    facts.writeUInt32LE(crc, 10)
    facts.writeUInt32LE(data.length, 14)
    facts.writeUInt32LE(size, 18)
    facts.writeUInt16LE(label.length, 22)
    const more = Buffer.alloc(14)
    more.writeUInt32LE((mode << 16) >>> 0, 6)
    more.writeUInt32LE(at, 10)
    files.push(Buffer.from('PK\x03\x04', 'latin1'), facts, label, data)
    list.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), facts, more, label) // Made on Unix, so that programs stay programs.
    at += 30 + label.length + data.length
  }
  const index = Buffer.concat(list)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 'latin1')
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...files, index, end])
}

/** The app itself, in one file. */
async function packed() {
  const dir = await mkdtemp(join(tmpdir(), 'aiwf-mac-'))
  try {
    const from = join(dir, 'app')
    for (const path of build.files) await cp(path.replace('/**', ''), join(from, path.replace('/**', '')), { recursive: true })
    const { version, description, author, type, main } = pkg
    await writeFile(join(from, 'package.json'), JSON.stringify({ name: pkg.name, productName: name, version, description, author, type, main }))
    const to = join(dir, 'app.asar')
    await asar.createPackage(from, to)
    return { content: await readFile(to), hash: createHash('sha256').update(asar.getRawHeader(to).headerString).digest('hex') }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

const app = await packed()
console.log(`Getting Electron ${electron.version} for macOS`)
const original = unzip(await readFile(await downloadArtifact({ version: electron.version, artifactName: 'electron', platform: 'darwin', arch: 'arm64', checksums })))

const info = plist.parse(text(original.find((e) => e.path === 'Electron.app/Contents/Info.plist')))
Object.assign(info, {
  CFBundleName: name,
  CFBundleDisplayName: name,
  CFBundleExecutable: name,
  CFBundleIdentifier: build.mac.appId,
  CFBundleIconFile: 'icon.icns',
  CFBundleShortVersionString: pkg.version,
  CFBundleVersion: pkg.version,
  LSApplicationCategoryType: build.mac.category,
  ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: app.hash } },
  ...build.mac.extendInfo
})

const OURS = ['Info.plist', 'Resources/electron.icns', 'Resources/default_app.asar', '_CodeSignature/'].map((path) => `Electron.app/Contents/${path}`)
const entries = original
  .filter(({ path }) => path !== 'version' && !OURS.some((own) => path.startsWith(own)))
  .map((entry) => {
    if (!entry.path.startsWith('Electron.app/')) return { ...entry, path: `${APP}Resources/${entry.path}` } // The licenses.
    const path = entry.path
      .replace(/^Electron\.app\/Contents\/MacOS\/Electron$/, `Electron.app/Contents/MacOS/${name}`)
      .replace('Electron.app/', `${name}.app/`)
      .replaceAll('Electron Helper', `${name} Helper`) // Electron looks for its helpers by the name of the app.
    const [, helper, kind] = /\/([^/]+ Helper(?: \((\w+)\))?)\.app\/Contents\/Info\.plist$/.exec(path) ?? []
    if (!helper) return { ...entry, path }
    const facts = {
      ...plist.parse(text(entry)),
      CFBundleName: helper,
      CFBundleDisplayName: helper,
      CFBundleExecutable: helper,
      CFBundleIdentifier: [build.mac.appId, 'helper', kind].filter(Boolean).join('.'),
      CFBundleVersion: pkg.version
    }
    return file(path, Buffer.from(plist.build(facts)))
  })
entries.push(file(`${APP}Info.plist`, Buffer.from(plist.build(info))), file(`${APP}Resources/icon.icns`, await readFile('resources/icon.icns')), file(`${APP}Resources/app.asar`, app.content))

const out = join('dist', `${name}-Mac-${pkg.version}.zip`)
await writeFile(out, zipped(entries))
console.log(`${out}, ${Math.round((await stat(out)).size / 1e6)} MB`)
