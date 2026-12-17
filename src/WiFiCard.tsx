import { useState } from 'react'
import { ArrowUpRight, Box, Check, CircleCheck, Download, LoaderCircle, RefreshCw, Settings2, ShieldCheck, Smartphone, Wifi, WifiOff, X } from 'lucide-react'
import type { DeviceInfo, ScanRecord, WiFiStatus } from './capture'
import { guideUrl } from './routes'

interface ScanChoices {
  records: ScanRecord[]
  selected: string
  choose: (id:string,name:string) => void
  blocked?: boolean
}

export function ScanChoices({records, selected, choose, blocked}: ScanChoices) {
  return records.map(item => <button className="scan-item" key={item.id} aria-pressed={item.id === selected}
    disabled={blocked || item.count < 10} onClick={() => choose(item.id === selected ? '' : item.id,item.name)}>
    <Box/><span>{item.name}<small>{item.count} frames · {item.distance.toFixed(1)} m · {item.hasFloor ? 'We recognize the ground' : 'Estimated ground'}</small>
      {item.directions !== undefined && <small>Captured {item.directions}/12 directions · {item.multiViewDirections} with multiple views</small>}
      {item.lowerSides !== undefined && item.upperSides !== undefined &&
        <small>Ground change {item.lowerSides}/4 zone · Change the top of the wall {item.upperSides}/4 zone
          {Math.min(item.lowerSides, item.upperSides) < 3 && ' · It’s recommended to each of us 3 zone'}</small>}
      {item.count < 10 && <small>It takes at least a bit of mapping 10 Frame, please rescan</small>}
    </span>
    {item.id === selected && <Check/>}
  </button>)
}

type Command = 'enable'|'disable'|'usb'|'forget'|'allow'|'reject'|'discard'
interface Props {
  wifi:WiFiStatus
  selected:string
  choose:ScanChoices['choose']
  run:(op:Command, id?:string) => void
  disabled:boolean
  usb:DeviceInfo|null
  checking:boolean
  refresh:()=>void
}

export function WiFiCard({wifi, selected, choose, run, disabled, usb, checking, refresh}:Props) {
  const [saving,setSaving] = useState(false)
  const [issue,setIssue] = useState('')
  async function saveScan(id:string) {
    setSaving(true)
    setIssue('')
    try {
      const res = await fetch('/api/workshop/wifi/export?scan='+encodeURIComponent(id), {
        method:'POST',headers:{'X-World-Workshop':'1'},cache:'no-store'
      })
      if (!res.ok || res.headers.get('Content-Type')!=='application/zip') {
        throw new Error((await res.json()).error || 'Scan pack not received.')
      }
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await res.blob())
      a.download = 'scan-'+id.slice(0,8)+'.zip'
      a.click()
      setTimeout(()=>URL.revokeObjectURL(a.href),60000)
    } catch(e) { setIssue(e instanceof Error?e.message:'Export Failed, please try again.') }
    finally { setSaving(false) }
  }
  const [forget,setForget] = useState(false)
  const [settings,setSettings] = useState(false)
  const {device, state, trusted, transfer, pairing} = wifi
  const diagnostic = usb?.wifi
  const fresh = diagnostic && Math.abs(Date.now()/1000 - diagnostic.updated) < 65
  const causes: Record<string,string> = {
    disabled:'Please be on the phone“World Capture → Wi-Fi Connect”Other Organiser.',
    background:'Unlock, please iPhone, Put it on“World Capture”Cut to the foreground.',
    permission:'Use iPhone Allow in Settings“World Capture”Access the local network and reopen App.',
    noWifi:'Phone not connected Wi-Fi, Please connect to Mac The Wireless Network.',
    subnet:'The matching address is not in the current cell phone section.Inspection Wi-Fi, Or to enter the above in the connection details of the cell phone Mac Address.',
    pairing:'Please check the matching code at both ends.',
    unpaired:'On the front page of the phone Wi-Fi Connect, choose the top desk for pairing.',
    rejected:'The pairing information has changed.Restart with connection settings USB Pair.',
    network:'Please allow cell phones to access the local network. Make sure both devices are identical Wi-Fi Down.',
    timeout:'Cellular connection timed out. Please confirm that two devices can be exchanged to check local network access and router isolation.',
    unreachable:'The phone is not connected to the desk for a while. Check the top address, Mac Local network privileges are isolated from the wireless network.',
    certificate:'The cell phone can’t check the match. Please confirm Mac Address or re pairing.',
  }
  const suggestion = fresh && state === 'waiting' ? causes[diagnostic.state] : ''
  const on = state !== 'off', online = !!device
  const pending = !!transfer && ['requested','receiving'].includes(transfer.state)
  const title = online ? 'iPhone Passed Wi-Fi Connect' : state === 'off' ? 'Wi-Fi Connection closed'
    : state === 'error' ? 'Wi-Fi Connection not available' : state === 'offline' ? 'Please Mac Connect to Wi-Fi'
    : state === 'starting' ? 'Starting Wi-Fi Connect' : 'Waiting iPhone Auto Connection'
  const info = online ? device.busy ? 'Scanning and automatically updating records after completion.'
    : !device.scans.length ? 'in“World Capture”Once the scan is done, the record will appear here automatically.'
    : 'If you choose a record, you can create a map.Keep“World Capture”in the foreground.'
    : state === 'off' ? 'It’s already paired up iPhone It’s gonna be the same Wi-Fi Autoconnect.'
    : state === 'error' ? 'Please check local network privileges and available storage space.Or pass USB Import.'
    : state === 'offline' ? 'Waiting for the available local area network address, automatically retry after connecting.'
    : suggestion || (trusted ? 'In the same Wi-Fi open“World Capture”, Allow local network access to reconnect.'
    : 'Same one Wi-Fi open“World Capture”, Allow access to local networks.First Wireless connection please order on your phone“Pair”.'
    )
  return <section className={'wifi-card' + (online ? ' online' : '')} aria-label="Wi-Fi Automatic Connectivity">
    <div className="wifi-header">
      <div className="wifi-symbol">{online ? <Wifi/> : on ? <Smartphone/> : <WifiOff/>}</div>
      <div className="source-status">
        <h3 aria-live="polite">{title}</h3>
        <small>{online ? 'World Capture ' + device.version + ' · ' + device.address :
          wifi.service ? wifi.service + ' · ' + wifi.address + ':' + wifi.port : 'LAN direct link'}</small>
      </div>
      {on ? <button className="icon" aria-label="Wi-Fi Connection Settings" title="Connection Settings" aria-expanded={settings}
        onClick={() => setSettings(!settings)}><Settings2/></button>
        : <button className="secondary" disabled={disabled} onClick={()=>run('enable')}>Open</button>}
    </div>
    {pairing ? <div className="wifi-pair" role="status">
      <div><ShieldCheck/>Check the matching numbers on the phone</div>
      <strong>{pairing.code}</strong>
      <small>Allow only when the number is identical at both ends.{trusted ? 'The pre-set will be replaced after pairing iPhone.' : ''}</small>
      <div className="row">
        <button className="secondary" disabled={disabled} onClick={()=>run('reject',pairing.id)}>Reject</button>
        <button className="primary" disabled={disabled || !!transfer} onClick={()=>run('allow',pairing.id)}>Allow pairing</button>
      </div>
    </div> : !transfer && <p>{info}</p>}
    {on && settings && <div className="wifi-config">
      {wifi.address && <div>Mac Address <b>{wifi.address}:{wifi.port}</b></div>}
      <p>{wifi.advertised ? 'Bonjour Automatically found active.' : 'Autodiscovering is not available, using paired addresses.'}Only paired phones can send scans. The workstation and the site library are only available on this machine.</p>
      <div className="row">
        {!online && <button className="flat" disabled={checking || disabled} onClick={refresh}><RefreshCw className={checking ? 'spin' : ''}/>Inspection USB</button>}
        {usb?.installed && wifi.address && <button className="flat" disabled={disabled || !!transfer} onClick={()=>run('usb')}>Pass USB Pair</button>}
        {trusted && <button className="flat" disabled={disabled || !!transfer} onClick={()=>setForget(!forget)}>Forget it iPhone</button>}
        <button className="flat" disabled={disabled || !!transfer} onClick={()=>run('disable')}>Close Connect</button>
      </div>
      {trusted && forget && <div className="row confirm-delete">Remove pair and disconnect?
        <button className="flat" onClick={()=>setForget(false)}>Cancel</button>
        <button className="flat" disabled={disabled} onClick={()=>{setForget(false);run('forget')}}>Make sure you forget</button>
      </div>}
    </div>}
    {transfer ? <div className="wifi-incoming">
      <h3>{pending ? <LoaderCircle className="spin"/> : transfer.state === 'ready' ? <CircleCheck/> : <WifiOff/>}
        {transfer.state === 'requested' ? 'I’m packing' : transfer.state === 'receiving' ? 'Receiving' :
          transfer.state === 'ready' ? 'Received' : 'Transfer Not Completed'} · {transfer.name}</h3>
      {pending && <progress value={transfer.total ? transfer.bytes : undefined} max={transfer.total}/>}
      <p>{transfer.error || (pending ? 'Keep iPhone Unlock. Waiting for transmission complete.' :
        (transfer.bytes/1024**2).toFixed(1) + ' MB · ' + Math.max(1, Math.ceil((transfer.expires-Date.now())/60_000)) + ' We can start the map in a minute.')}</p>
      <button className="flat" onClick={()=>run('discard')} disabled={disabled}><X/>{pending ? 'Unaccept' : transfer.state === 'ready' ? 'Discard temporary documents' : 'Close'}</button>
    </div> : !!device?.scans.length && <div className="wifi-list">
      <ScanChoices records={device.scans} selected={selected} choose={choose} blocked={device.busy}/>
    </div>}
    {online && selected && !transfer && device.scans.some(r=>r.id===selected) &&
      <button className="flat" disabled={saving || disabled || device.busy} onClick={()=>saveScan(selected)}>
        {saving?<LoaderCircle className="spin"/>:<Download/>}Export Original Scan ZIP
      </button>}
    {issue && <p role="alert">{issue}</p>}
    {on && !transfer && <div className="wifi-foot">
      <span><ShieldCheck/>{online ? 'Encrypt Direct · Send selected records only' : trusted ? 'Matched · Auto Reconnect' : 'Automatic Reconnecting after pairing'}</span>
      <a href={guideUrl+'#phone-guide'} target="_blank" rel="noopener">Viewing<ArrowUpRight/></a>
    </div>}
  </section>
}
