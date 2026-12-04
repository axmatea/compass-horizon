import {createHash} from 'node:crypto'
import {getTemplate} from './catalog.mjs'
import {renderTemplatePreview,templatePreviewScript} from './preview.mjs'
import {exportPurchasedTemplate} from './delivery.mjs'
import {readBody} from '../platform/http.mjs'

export const purchaseRoute = /^\/api\/templates\/([a-z][a-z0-9-]{0,39})\/(checkout|purchase|download)$/
export const templateWebhook = '/api/templates/webhook'

// Public previews never depend on accounts or the payment provider.
export async function handleTemplateRequest(req,res,url,purchases) {
  const path=url.pathname
  if(path!=='/api/templates' && !path.startsWith('/api/templates/'))return false
  if(path===templateWebhook)return false
  const json=(status,body,headers={})=>{
    const bytes=Buffer.from(JSON.stringify(body))
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':bytes.length,...headers})
    res.end(req.method==='HEAD'?undefined:bytes)
    return true
  }
  const readOnly=()=>['GET','HEAD'].includes(req.method)
  if(path==='/api/templates') {
    if(!readOnly())return json(405,{error:'method_not_allowed'},{Allow:'GET, HEAD'})
    return json(200,await purchases.catalog())
  }
  if(path==='/api/templates/terms') {
    if(!readOnly())return json(405,{error:'method_not_allowed'},{Allow:'GET, HEAD'})
    const terms=purchases.terms()
    if(!terms)return json(404,{error:'not_found'})
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; sandbox")
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'})
    res.end(req.method==='HEAD'?undefined:terms)
    return true
  }
  const match=path.match(/^\/api\/templates\/([a-z][a-z0-9-]{0,39})(?:\/(preview|checkout|purchase|download))?$/)
  const template=match && getTemplate(match[1])
  if(!template)return json(404,{error:'template_not_found'})
  if(match[2]==='checkout') {
    if(req.method!=='POST')return json(405,{error:'method_not_allowed'},{Allow:'POST'})
    if(!(await purchases.catalog()).purchasesEnabled)return json(503,{error:'purchases_not_enabled',message:'Purchases open soon.'})
    return false
  }
  if(match[2]==='purchase'||match[2]==='download') {
    if(!readOnly())return json(405,{error:'method_not_allowed'},{Allow:'GET, HEAD'})
    return false
  }
  if(!readOnly())return json(405,{error:'method_not_allowed'},{Allow:'GET, HEAD'})
  if(!match[2]) {
    const {templates,...config}=await purchases.catalog()
    return json(200,{template:templates.find(item=>item.id===template.id),...config})
  }
  const html=renderTemplatePreview(template.id)
  if(typeof html!=='string')return json(404,{error:'template_not_found'})
  const script=templatePreviewScript(template.id)
  const policy=script?`'sha256-${createHash('sha256').update(script).digest('base64')}'`:"'none'"
  const bytes=Buffer.from(html),etag='"'+createHash('sha256').update(bytes).digest('hex')+'"'
  res.setHeader('Content-Security-Policy',`default-src 'none'; script-src ${policy}; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'`)
  res.setHeader('X-Frame-Options','SAMEORIGIN')
  res.setHeader('X-Robots-Tag','noindex,nofollow')
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()')
  const headers={'Content-Type':'text/html; charset=utf-8','Cache-Control':'public, max-age=0, must-revalidate',ETag:etag}
  if(req.headers['if-none-match']===etag){res.writeHead(304,headers);res.end();return true}
  res.writeHead(200,{...headers,'Content-Length':bytes.length})
  res.end(req.method==='HEAD'?undefined:bytes)
  return true
}

export async function handleTemplatePurchase(req,res,{target,owner,json,purchases}) {
  const [,id,action]=target
  if(action==='checkout') {
    const input=await readBody(req,2048)
    if(Object.keys(input).some(key=>key!=='requestKey'&&key!=='termsVersion'))return json(400,{error:'invalid_input'})
    return json(200,await purchases.checkout(owner,id,input.requestKey,input.termsVersion))
  }
  if(action==='purchase')return json(200,await purchases.status(owner,id))
  const terms=await purchases.purchaseLicense(owner,id)
  if(!terms)return json(404,{error:'template_purchase_required'})
  const data=exportPurchasedTemplate(id,terms)
  res.writeHead(200,{'Content-Type':'application/zip','Content-Length':data.length,'Cache-Control':'private, no-store',
    'Content-Disposition':`attachment; filename="compass-${id}.zip"`})
  res.end(req.method==='HEAD'?undefined:data)
}
