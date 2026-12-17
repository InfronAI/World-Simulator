import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { maxUpload, movieExt } from '../src/capture.ts'

export class UserError extends Error {
  status: number
  constructor(message: string, status = 400) { super(message); this.status=status }
}

export function reply(res: ServerResponse, data: unknown, status = 200) {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(data))
}

export function fail(res: ServerResponse, error: unknown) {
  if (error instanceof UserError) reply(res, { error: error.message }, error.status)
  else reply(res, { error: 'The operation is not complete. Check the file or the server storage space.' }, 500)
}

export type Upload = { path: string; ext: string; remove: () => Promise<void> }

export async function receive(req: IncomingMessage, ext: string, update: (bytes: number, total: number) => void, photo = false): Promise<Upload> {
  if (photo ? ext !== 'jpg' : !movieExt.test(ext)) throw new UserError('File format does not meet the reception requirements.')
  const total = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(total) || total <= 0 || total > (photo ? 15 * 1024**2 : maxUpload)) throw new UserError('File size exceeds limit or is empty.')
  const root = await mkdtemp(join(tmpdir(), 'world-capture-'))
  const path = join(root, 'capture.' + ext)
  const remove = () => rm(root, { force: true, recursive: true })
  let bytes = 0
  try {
    await pipeline(req, async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length
        if (bytes > total) throw new UserError('File size does not match.')
        update(bytes, total)
        yield chunk
      }
    }, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
    if (bytes !== total) throw new UserError('Transfer aborted. Please try again.')
    return { path, ext, remove }
  } catch (error) {
    await remove()
    throw error
  }
}
