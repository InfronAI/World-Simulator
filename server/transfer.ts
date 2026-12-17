import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { fail, receive, reply, UserError, type Upload } from './files.ts'
import type { PhoneLink } from '../src/capture.ts'

const exec = promisify(execFile)

export function lanAddress() {
  const results = Object.entries(networkInterfaces()).filter(([key]) => /^(en\d+|eth\d+|wl\w*)$/.test(key))
  return results.flatMap(([, addresses]) => addresses ?? []).find(a => a.family === 'IPv4' &&
    !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))?.address
}

// Opt-in, one-use inbox. The phone never sees the workbench or any library content.
export class Transfer {
  state: PhoneLink | null = null
  private http?: Server
  private timer?: NodeJS.Timeout
  private file?: Upload
  private starting = false
  private epoch = 0

  async start(python: string, purpose: PhoneLink['purpose'] = 'scan') {
    if (this.state || this.starting) throw new UserError('There’s been a receiving mission.', 409)
    const host = lanAddress()
    if (!host) throw new UserError('No local area network found. Please connect the two devices to the same credible Wi-Fi, Or drop it in a space.')
    this.starting = true
    const epoch = ++this.epoch
    try {
      const path = '/' + randomBytes(24).toString('base64url')
      const server = this.http = createServer((req, res) => {
        this.handle(req, res, epoch, path).catch(error => fail(res, error))
      })
      server.requestTimeout = 15 * 60 * 1000
      server.headersTimeout = 15 * 1000
      server.maxConnections = 6
      await new Promise<void>((ok, reject) => {
        server.once('error', reject)
        server.listen(0, host, ok)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error()
      const url = `http://${host}:${address.port}${path}`
      const { stdout } = await exec(python, ['-c',
        'import sys,qrcode,io,base64; b=io.BytesIO(); qrcode.make(sys.argv[1]).save(b, format="PNG"); print(base64.b64encode(b.getvalue()).decode())', url],
      { timeout: 12000 })
      if (this.epoch !== epoch) throw new UserError('Canceled transfer.')
      this.state = { purpose, state: 'waiting', expires: 0, url, qr: 'data:image/png;base64,' + stdout.trim(), bytes: 0 }
      this.expire(5)
      return this.state
    } catch (error) {
      await this.stop()
      if (error instanceof UserError) throw error
      throw new UserError('Unable to turn on the reception. Check your network and map environment.')
    } finally { this.starting = false }
  }

  private expire(minutes: number) {
    clearTimeout(this.timer)
    if (this.state) this.state.expires = Date.now() + minutes * 60_000
    this.timer = setTimeout(() => { void this.stop() }, minutes * 60_000)
    this.timer.unref()
  }

  private async handle(req: IncomingMessage, res: ServerResponse, epoch: number, path: string) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src blob:; media-src blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
    const url = new URL(req.url || '/', 'http://localhost')
    const current = this.state
    if (!current?.url || current.state !== 'waiting' || epoch !== this.epoch ||
      url.pathname !== path || req.headers.host !== new URL(current.url).host) {
      return reply(res, { error: 'The receiving link does not exist or has expired.' }, 404)
    }
    if (req.method === 'GET') {
      const body = (await readFile(resolve('server/phone.html'), 'utf8')).replace('data-purpose="scan"', 'data-purpose="' + current.purpose + '"')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(body)
      return
    }
    if (req.method !== 'POST' || req.headers.origin !== new URL(current.url).origin ||
      req.headers['x-world-upload'] !== '1') return reply(res, { error: 'Only the files selected on this cell phone page are received.' }, 403)
    const ext = url.searchParams.get('type') ?? ''
    current.state = 'receiving'
    this.expire(15)
    try {
      const uploaded = await receive(req, ext, (bytes, total) => { Object.assign(current, { bytes, total }) }, current.purpose === 'photo')
      if (this.epoch !== epoch) { await uploaded.remove(); return }
      this.file = uploaded
      this.state = { purpose: current.purpose, state: 'ready', bytes: current.bytes, fileType: ext, expires: 0 }
      const cameraHeight = Number(req.headers['x-world-height'])
      if (current.purpose === 'scan' && ext !== 'zip' && cameraHeight >= .5 && cameraHeight <= 2.5) {
        this.state.cameraHeight = Math.round(cameraHeight * 100) / 100
      }
      this.expire(20)
      reply(res, { ok: true })
      this.http?.close()
    } catch (error) {
      if (this.epoch === epoch) {
        current.state = 'waiting'
        current.bytes = 0
        this.expire(5)
      }
      throw error
    }
  }

  take(purpose: PhoneLink['purpose'] = 'scan') {
    if (!this.file || this.state?.purpose !== purpose) throw new UserError('No corresponding files received, please re-select on your cell phone.')
    const file = this.file
    this.file = undefined
    void this.stop()
    return file
  }

  async stop() {
    this.epoch++
    clearTimeout(this.timer)
    this.http?.close()
    this.http?.closeAllConnections()
    this.http = undefined
    const pending = this.file
    this.file = undefined
    this.state = null
    await pending?.remove()
  }
}
