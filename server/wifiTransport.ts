import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BlockList, isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fail, reply } from './files.ts'

const exec = promisify(execFile)
const privateNetwork = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
export interface NetworkAddress { address: string; prefix: number }
export interface Endpoint { address: string; port: number; pin: string }

export function localNetwork(): NetworkAddress | undefined {
  const devices = Object.entries(networkInterfaces())
    .filter(([name]) => /^(en\d+|eth\d+|wl\w*)$/.test(name))
    .sort(([a], [b]) => Number(b === 'en0') - Number(a === 'en0'))
  for (const [, interfaces] of devices) {
    const ip = interfaces?.find(i => !i.internal && i.family === 'IPv4' && i.cidr && privateNetwork.test(i.address))
    if (ip?.cidr) return { address: ip.address, prefix: Number(ip.cidr.split('/')[1]) }
  }
}

interface Identity { key: string; cert: string }
async function identity(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'receiver.json')
  try { return JSON.parse(await readFile(path, 'utf8')) as Identity }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  // The private key lives in the per-user support directory, never in the web
  // root, a discovery record, the signed app, or the public pairing response.
  const tmp = await mkdtemp(join(dir, '.tls-'))
  try {
    const keyFile = join(tmp, 'key.pem'), certFile = join(tmp, 'receiver.pem')
    await exec('/usr/bin/openssl', ['req', '-nodes', '-newkey', 'rsa:2048', '-x509', '-sha256',
      '-days', '1825', '-subj', '/CN=World Simulator', '-addext', 'subjectAltName=DNS:worldscan.local',
      '-keyout', keyFile, '-out', certFile], { timeout: 15_000 })
    const result = { key: await readFile(keyFile, 'utf8'), cert: await readFile(certFile, 'utf8') }
    try { await writeFile(path, JSON.stringify(result), { mode: 0o600, flag: 'wx' }) }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      return JSON.parse(await readFile(path, 'utf8')) as Identity
    }
    return result
  } finally { await rm(tmp, { recursive: true, force: true }) }
}

export interface TransportOptions {
  network?: () => NetworkAddress | undefined
  port?: number
  advertise?: boolean
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

// A separate TLS listener for the native app. No Vite, browser, library or
// workshop administration routes are ever served on this network interface.
export class WiFiTransport {
  endpoint?: Endpoint
  state: 'off' | 'starting' | 'offline' | 'waiting' | 'error' = 'off'
  private server?: Server
  private publisher?: ChildProcess
  private timer?: NodeJS.Timeout
  private revision = 0
  private opening = false
  private prefix?: number
  private tls?: Identity

  constructor(private dir: string, private handler: Handler, private options: TransportOptions = {}) {}
  get service() { return this.endpoint ? 'World Simulator ' + this.endpoint.pin.slice(0, 4).toUpperCase() : undefined }
  get advertised() { return !!this.publisher }
  private unpublish = () => {
    const child = this.publisher
    this.publisher = undefined
    child?.kill()
    process.removeListener('exit', this.unpublish)
  }
  private publish() {
    if (!this.endpoint || this.publisher || this.options.advertise === false || process.platform !== 'darwin') return
    const { address, port, pin } = this.endpoint
    // Publish only the endpoint and its public fingerprint. Browsing is
    // scoped to this app's service type. No probing of LAN hosts.
    const child = this.publisher = spawn('/usr/bin/dns-sd',
      ['-R', this.service!, '_worldscan._tcp', 'local.', String(port),
        'v=1', 'ip=' + address, 'port=' + port, 'pin=' + pin], { stdio:'ignore' })
    process.once('exit', this.unpublish)
    const cleanup = () => { if (child === this.publisher) this.unpublish() }
    child.once('error', cleanup)
    child.once('exit', cleanup)
  }
  async start() {
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), 6000)
      this.timer.unref()
    }
    await this.refresh()
  }
  async refresh() {
    if (this.opening || !this.timer) return
    const n = (this.options.network ?? localNetwork)()
    if (n && this.endpoint && this.endpoint.address === n.address && this.prefix === n.prefix) {
      this.publish()
      return
    }
    this.closeListener()
    if (!n) { this.state = 'offline'; return }
    this.opening = true
    this.state = 'starting'
    const revision = this.revision
    try {
      const tls = this.tls ??= await identity(this.dir)
      if (revision !== this.revision) return
      const fingerprint = new X509Certificate(tls.cert).fingerprint256.replaceAll(':','').toLowerCase()
      const subnet = new BlockList()
      subnet.addSubnet(n.address, n.prefix)
      const server = this.server = createServer({ ...tls, minVersion:'TLSv1.2', handshakeTimeout:6000,
        maxHeaderSize:4096 }, (req,res) => {
        const remote = req.socket.remoteAddress
        if (!remote || !isIPv4(remote) || !subnet.check(remote) || req.headers.origin ||
            req.headers['sec-fetch-site'] || req.headers.host !== n.address + ':' + this.endpoint?.port) {
          return reply(res, { error: 'Only local collector requests are accepted.' }, 403)
        }
        void this.handler(req, res).catch(error => fail(res,error))
      })
      server.maxConnections = 12
      server.headersTimeout = 10_000
      server.requestTimeout = 15 * 60_000
      server.keepAliveTimeout = 6_000
      const listen = (port:number) => new Promise<void>((ok, reject) => {
        const failed = (error:Error) => { server.removeListener('listening', done); reject(error) }
        const done = () => { server.removeListener('error', failed); ok() }
        server.once('error',failed)
        server.once('listening',done)
        server.listen(port,n.address)
      })
      try { await listen(this.options.port ?? 5187) }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || revision !== this.revision) throw e
        await listen(0)
      }
      if (revision !== this.revision) { server.close(); return }
      const actual = server.address()
      if (!actual || typeof actual === 'string') throw new Error()
      server.on('error', () => {
        if (server === this.server) { this.closeListener(); this.state = 'error' }
      })
      this.endpoint = { address:n.address, port:actual.port, pin:fingerprint }
      this.prefix = n.prefix
      this.state = 'waiting'
      this.publish()
    } catch {
      if (revision === this.revision) { this.closeListener(); this.state = 'error' }
    } finally { this.opening = false }
  }
  private closeListener() {
    this.revision++
    this.unpublish()
    this.endpoint = undefined
    this.server?.close()
    this.server?.closeAllConnections()
    this.server = undefined
  }
  stop() {
    clearInterval(this.timer)
    this.timer = undefined
    this.closeListener()
    this.state = 'off'
  }
}
