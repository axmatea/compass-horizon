import Stripe from 'stripe';
import {createHash,randomUUID} from 'node:crypto';
import {stripeId,verifyBillingStorage} from '../billing/environment.mjs';
import {reject} from '../billing/policy.mjs';
import {getTemplate,TEMPLATE_CATALOG} from './catalog.mjs';

const currency='usd';
const seconds=60*60;
const orderMetadata='compass_template_order';
const termsMetadata='compass_template_terms';
const digest=text=>createHash('sha256').update(text).digest('hex');
const ref=value=>typeof value==='string'?value:value?.id;
const closedCatalog={templates:TEMPLATE_CATALOG,purchasesEnabled:false};
const sessionEvents=new Set(['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.async_payment_failed','checkout.session.expired']);
const reversalEvents=new Set(['charge.refunded','charge.dispute.created']);

function amount(value) {
  return typeof value==='string'&&/^\d{2,8}$/.test(value)&&Number(value)>=50?Number(value):null;
}

function accountOrigin(env,mode) {
  try {
    const url=new URL(env.COMPASS_ACCOUNT_ORIGIN);
    if(url.username||url.password||url.search||url.hash||url.pathname!=='/')return null;
    if(mode==='live')return env.COMPASS_ACCOUNT_MODE==='production'&&url.origin==='https://mycompass.world'?url.origin:null;
    if(env.COMPASS_ACCOUNT_MODE!=='staging'||['mycompass.world','www.mycompass.world'].includes(url.hostname.replace(/\.+$/,'')))return null;
    if(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname))return url.origin;
  } catch {}
  return null;
}

function hostedCheckout(url,id) {
  try {
    const value=new URL(url);
    return value.origin==='https://checkout.stripe.com'&&!value.username&&!value.password&&value.pathname==='/c/pay/'+id?value.href:null;
  } catch { return null; }
}

function requireTarget(owner,templateId) {
  if(typeof owner!=='string'||!/^[A-Za-z0-9_-]{1,160}$/.test(owner))reject(400,'invalid_template_owner');
  const template=getTemplate(templateId);
  if(!template)reject(404,'template_not_found');
  return template;
}

function initStore(db,mode,merchant) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS template_checkout_binding (
      id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('test','live')), merchant TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS template_checkout_binding_no_update BEFORE UPDATE ON template_checkout_binding
      BEGIN SELECT RAISE(ABORT,'immutable_template_checkout_binding'); END;
    CREATE TRIGGER IF NOT EXISTS template_checkout_binding_no_delete BEFORE DELETE ON template_checkout_binding
      BEGIN SELECT RAISE(ABORT,'immutable_template_checkout_binding'); END;
    CREATE TABLE IF NOT EXISTS template_checkout_order (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, template_id TEXT NOT NULL, request_key TEXT NOT NULL,
      amount_minor INTEGER NOT NULL, currency TEXT NOT NULL, terms TEXT NOT NULL, terms_version TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','paid','expired','failed','refunded','disputed')),
      session_id TEXT UNIQUE, checkout_url TEXT, payment_intent TEXT UNIQUE, expires_at INTEGER NOT NULL,
      UNIQUE(owner,request_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS template_checkout_one_active_order
      ON template_checkout_order(owner,template_id) WHERE status IN ('pending','paid','disputed');
    CREATE INDEX IF NOT EXISTS template_checkout_owner ON template_checkout_order(owner,template_id);
  `);
  db.prepare('INSERT INTO template_checkout_binding(id,mode,merchant) VALUES (1,?,?) ON CONFLICT DO NOTHING').run(mode,merchant);
}

function binding(db) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='template_checkout_binding'").get()
    ? db.prepare('SELECT mode,merchant FROM template_checkout_binding WHERE id=1').get()
    : null;
}

function transaction(db,run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=run();
    db.exec('COMMIT');
    return result;
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** One-time purchases use an independent ledger and never grant build credits. */
export function createTemplatePurchases({accounts,env=process.env,stripe:stripeClient,storageInspector,now=Date.now}={}) {
  const saleMode=env.COMPASS_TEMPLATE_CHECKOUT_MODE;
  const mode=env.COMPASS_ACCOUNT_MODE==='production'?'live':'test';
  const origin=accountOrigin(env,mode);
  const key=env.COMPASS_TEMPLATE_STRIPE_SECRET_KEY;
  const secret=env.COMPASS_TEMPLATE_STRIPE_WEBHOOK_SECRET;
  const merchant=env.COMPASS_TEMPLATE_STRIPE_ACCOUNT_ID;
  const prices={website:amount(env.COMPASS_TEMPLATE_WEBSITE_PRICE_CENTS),mobile:amount(env.COMPASS_TEMPLATE_MOBILE_PRICE_CENTS)};
  const approvedText=typeof env.COMPASS_TEMPLATE_TERMS_TEXT==='string'&&Buffer.byteLength(env.COMPASS_TEMPLATE_TERMS_TEXT)<=16000
    ? env.COMPASS_TEMPLATE_TERMS_TEXT.trim() : '';
  const termsVersion=approvedText?digest(approvedText):null;
  const transport=origin&&stripeId(merchant,'acct')&&typeof key==='string'&&new RegExp('^(?:sk|rk)_'+mode+'_[A-Za-z0-9_]{8,}$').test(key)
    && typeof secret==='string'&&/^whsec_[A-Za-z0-9_]{8,}$/.test(secret);
  const configured=transport&&saleMode===mode&&prices.website!==null&&prices.mobile!==null&&termsVersion;
  const stripe=transport?(stripeClient||new Stripe(key,{timeout:8000,maxNetworkRetries:1})):null;
  const inFlight=new Map();
  let readyTask,lastReadyUntil=0,lastReadyDb=null;

  async function database() {
    if(!origin||!accounts)return null;
    await accounts.ready;
    return accounts.publicConfig().configured?accounts.database:null;
  }

  async function ownedStore() {
    const db=await database();
    return db&&binding(db)?.mode===mode?db:null;
  }

  async function readProvider(run) {
    try {return await run();}
    catch {reject(502,'template_checkout_provider_unavailable');}
  }

  function salesReady() {
    if(!configured)return Promise.resolve(null);
    if(now()<lastReadyUntil)return Promise.resolve(lastReadyDb);
    if(!readyTask)readyTask=(async()=>{
      const db=await database();
      if(!db||mode==='live'&&!await verifyBillingStorage(db,env,storageInspector))return null;
      const existing=binding(db);
      if(existing&&(existing.mode!==mode||existing.merchant!==merchant))return null;
      const account=await readProvider(()=>stripe.accounts.retrieve());
      if(account?.id!==merchant||account.object!=='account'||mode==='live'&&account.charges_enabled!==true)return null;
      if(!existing)initStore(db,mode,merchant);
      const bound=binding(db);
      return bound.mode===mode&&bound.merchant===merchant?db:null;
    })().catch(()=>null).then(db=>{
      lastReadyDb=db;
      lastReadyUntil=now()+(db?60_000:10_000);
      return db;
    }).finally(()=>{readyTask=null;});
    return readyTask;
  }

  const orderById=(db,id)=>db.prepare('SELECT * FROM template_checkout_order WHERE id=?').get(id);
  const paidOrder=(db,owner,id)=>db.prepare("SELECT * FROM template_checkout_order WHERE owner=? AND template_id=? AND status='paid'").get(owner,id);
  const callback=(id,result)=>origin+'/?template='+id+'&purchase='+result;
  const metadata=order=>({[orderMetadata]:order.id,[termsMetadata]:order.terms_version,compass_template_id:order.template_id});
  const sameMetadata=(value,order)=>Object.entries(metadata(order)).every(([name,expected])=>value?.[name]===expected);

  function assertSession(session,order) {
    if(session?.object!=='checkout.session'||session.livemode!==(mode==='live')||!stripeId(session.id,'cs_'+mode)
      ||order.session_id&&session.id!==order.session_id||session.mode!=='payment'||session.client_reference_id!==order.id
      ||session.currency!==order.currency||session.amount_total!==order.amount_minor||session.amount_subtotal!==order.amount_minor
      ||!sameMetadata(session.metadata,order))reject(409,'template_checkout_mismatch');
  }

  async function catalog() {
    if(!await salesReady())return await ownedStore()?{...closedCatalog,ownedDownloads:true}:closedCatalog;
    return {templates:TEMPLATE_CATALOG.map(template=>({...template,price:{amountMinor:prices[template.kind],currency},purchaseEnabled:true})),
      purchasesEnabled:true,purchaseMode:mode,termsUrl:'/api/templates/terms',termsVersion};
  }

  async function checkout(owner,templateId,requestKey,acceptedTerms) {
    const template=requireTarget(owner,templateId);
    if(typeof requestKey!=='string'||!/^[A-Za-z0-9_-]{16,100}$/.test(requestKey))reject(400,'invalid_template_checkout_key');
    const db=await salesReady();
    if(!db)reject(503,'purchases_not_enabled');
    if(paidOrder(db,owner,templateId))return {owned:true};
    if(acceptedTerms!==termsVersion)reject(409,'template_terms_changed');
    const order=transaction(db,()=>{
      const previous=db.prepare('SELECT * FROM template_checkout_order WHERE owner=? AND request_key=?').get(owner,requestKey);
      if(previous&&previous.template_id!==templateId)reject(409,'template_checkout_key_conflict');
      const active=db.prepare("SELECT * FROM template_checkout_order WHERE owner=? AND template_id=? AND status IN ('pending','paid','disputed')").get(owner,templateId);
      if(active)return active;
      if(previous)reject(409,'template_checkout_retry_required');
      const id='tp_'+randomUUID();
      const expiresAt=Math.floor(now()/1000)+seconds;
      db.prepare(`INSERT INTO template_checkout_order(id,owner,template_id,request_key,amount_minor,currency,terms,terms_version,status,expires_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?)`).run(id,owner,templateId,requestKey,prices[template.kind],currency,approvedText,termsVersion,expiresAt);
      return orderById(db,id);
    });
    if(order.status==='paid')return {owned:true};
    if(order.status==='disputed')reject(409,'template_purchase_disputed');
    if(inFlight.has(order.id))return inFlight.get(order.id);
    const pending=checkoutLink(db,order,template).finally(()=>inFlight.delete(order.id));
    inFlight.set(order.id,pending);
    return pending;
  }

  async function checkoutLink(db,order,template) {
    if(Math.floor(now()/1000)>=order.expires_at) {
      // A timeout never demonstrates non-payment. Reopen only after Stripe
      // confirms that the prior session expired without a payment.
      if(!order.session_id)reject(409,'template_checkout_pending');
      const session=await readProvider(()=>stripe.checkout.sessions.retrieve(order.session_id));
      assertSession(session,order);
      if(session.status!=='expired'||session.payment_status!=='unpaid')reject(409,'template_checkout_pending');
      db.prepare("UPDATE template_checkout_order SET status='expired', checkout_url=NULL WHERE id=? AND status='pending'").run(order.id);
      reject(409,'template_checkout_retry_required');
    }
    if(order.amount_minor!==prices[template.kind]||order.terms_version!==termsVersion)reject(409,'template_checkout_pending');
    if(order.session_id) {
      const url=hostedCheckout(order.checkout_url,order.session_id);
      if(url)return {url};
      reject(409,'template_checkout_pending');
    }
    const details=metadata(order);
    const result=await readProvider(()=>stripe.checkout.sessions.create({
      mode:'payment',payment_method_types:['card'],adaptive_pricing:{enabled:false},
      client_reference_id:order.id,metadata:details,payment_intent_data:{metadata:details},expires_at:order.expires_at,
      success_url:callback(template.id,'success'),cancel_url:callback(template.id,'cancel'),
      line_items:[{quantity:1,price_data:{currency:order.currency,unit_amount:order.amount_minor,product_data:{name:template.name+' · COMPASS template'}}}],
    },{idempotencyKey:'compass:template:'+order.id}));
    assertSession(result,order);
    const url=hostedCheckout(result.url,result.id);
    if(!url||result.status!=='open'||result.payment_status!=='unpaid'||result.expires_at!==order.expires_at
      ||result.success_url!==callback(template.id,'success')||result.cancel_url!==callback(template.id,'cancel'))reject(502,'invalid_template_checkout_response');
    const latest=transaction(db,()=>{
      const fresh=orderById(db,order.id);
      if(fresh.session_id&&fresh.session_id!==result.id)reject(409,'template_checkout_mismatch');
      if(fresh.status==='pending')db.prepare('UPDATE template_checkout_order SET session_id=?, checkout_url=? WHERE id=?').run(result.id,url,order.id);
      return fresh;
    });
    if(latest.status==='paid')return {owned:true};
    if(latest.status!=='pending')reject(409,'template_checkout_retry_required');
    return {url};
  }

  async function status(owner,templateId) {
    requireTarget(owner,templateId);
    const db=await ownedStore();
    const order=db?.prepare('SELECT status,session_id,checkout_url,expires_at FROM template_checkout_order WHERE owner=? AND template_id=? ORDER BY rowid DESC LIMIT 1').get(owner,templateId);
    const reusable=order?.status==='pending'&&order.expires_at>Math.floor(now()/1000)&&hostedCheckout(order.checkout_url,order.session_id);
    return {owned:order?.status==='paid',status:reusable?'open':order?.status||'available'};
  }

  async function purchaseLicense(owner,templateId) {
    requireTarget(owner,templateId);
    const db=await ownedStore();
    return db?paidOrder(db,owner,templateId)?.terms??null:null;
  }

  async function webhook(body,signature) {
    if(!stripe)reject(503,'purchases_not_enabled');
    let event;
    try {event=stripe.webhooks.constructEvent(body,signature,secret);}
    catch {reject(400,'invalid_template_webhook_signature');}
    if(event?.object!=='event'||event.account||event.livemode!==(mode==='live'))reject(400,'invalid_template_webhook_event');
    if(!sessionEvents.has(event.type)&&!reversalEvents.has(event.type))return {received:true};
    const db=await ownedStore();
    if(!db||binding(db).merchant!==merchant)reject(503,'purchases_not_enabled');
    const object=event.data?.object;
    if(reversalEvents.has(event.type))await revoke(db,event.type,object);
    else settle(db,event.type,object);
    return {received:true};
  }

  function settle(db,eventType,session) {
    const id=session?.metadata?.[orderMetadata];
    if(typeof id!=='string')return;
    transaction(db,()=>{
      const order=orderById(db,id);
      if(!order)return;
      assertSession(session,order);
      const payment=ref(session.payment_intent);
      if(order.payment_intent&&payment!==order.payment_intent)reject(409,'template_checkout_mismatch');
      if(order.status!=='pending')return;
      let next='pending';
      if(eventType==='checkout.session.expired'&&session.status==='expired'&&session.payment_status==='unpaid')next='expired';
      else if(eventType==='checkout.session.async_payment_failed'&&session.payment_status==='unpaid')next='failed';
      else if(['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(eventType)
        &&session.status==='complete'&&session.payment_status==='paid'&&stripeId(payment,'pi'))next='paid';
      db.prepare('UPDATE template_checkout_order SET status=?,session_id=?,payment_intent=?,checkout_url=NULL WHERE id=?')
        .run(next,session.id,stripeId(payment,'pi')?payment:null,order.id);
    });
  }

  async function revoke(db,eventType,object) {
    if(object?.livemode!==(mode==='live'))reject(400,'invalid_template_webhook_event');
    const disputed=eventType==='charge.dispute.created';
    if(!disputed&&object?.refunded!==true)return;
    const chargeId=disputed?ref(object.charge):object?.id;
    if(!stripeId(chargeId,'ch'))return;
    // Retrieve a dispute's charge to recover the Checkout metadata even when
    // Stripe delivers the dispute before the completed Checkout event.
    const charge=disputed?await readProvider(()=>stripe.charges.retrieve(chargeId)):object;
    const payment=ref(charge?.payment_intent);
    if(charge?.object!=='charge'||charge.id!==chargeId||charge.livemode!==(mode==='live')||!stripeId(payment,'pi'))reject(409,'template_checkout_mismatch');
    transaction(db,()=>{
      const id=charge.metadata?.[orderMetadata];
      const row=db.prepare('SELECT * FROM template_checkout_order WHERE payment_intent=?').get(payment)
        ||(typeof id==='string'?orderById(db,id):null);
      if(!row)return;
      if(row.payment_intent&&row.payment_intent!==payment||!sameMetadata(charge.metadata,row)||charge.amount!==row.amount_minor
        ||charge.currency!==row.currency||!disputed&&charge.amount_refunded!==row.amount_minor)reject(409,'template_checkout_mismatch');
      if(['pending','paid','disputed','refunded'].includes(row.status))db.prepare('UPDATE template_checkout_order SET status=?,payment_intent=?,checkout_url=NULL WHERE id=?')
        .run(disputed?'disputed':'refunded',payment,row.id);
    });
  }

  return {catalog,checkout,status,purchaseLicense,webhook,terms:()=>configured?approvedText:null};
}
