import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import Stripe from 'stripe';
import {createTemplatePurchases} from '../marketplace/purchases.mjs';

const origin='http://127.0.0.1:9000';
const merchant='acct_TemplateFixture';
const secret='whsec_template_fixture';
const terms='Synthetic test terms. No commercial sale.';
const config={COMPASS_ACCOUNT_MODE:'staging',COMPASS_ACCOUNT_ORIGIN:origin,COMPASS_TEMPLATE_CHECKOUT_MODE:'test',
  COMPASS_TEMPLATE_WEBSITE_PRICE_CENTS:'2900',COMPASS_TEMPLATE_MOBILE_PRICE_CENTS:'5900',COMPASS_TEMPLATE_TERMS_TEXT:terms,
  COMPASS_TEMPLATE_STRIPE_SECRET_KEY:'sk_test_template_fixture',COMPASS_TEMPLATE_STRIPE_WEBHOOK_SECRET:secret,COMPASS_TEMPLATE_STRIPE_ACCOUNT_ID:merchant};
const source=(database,env,stripe,now)=>createTemplatePurchases({accounts:{database,ready:Promise.resolve(),publicConfig:()=>({configured:true})},env,stripe,now});
const code=value=>error=>error?.code===value;

function fixture(t,overrides={}) {
  const database=new DatabaseSync(':memory:');
  t.after(()=>database.close());
  const env={...config,...overrides};
  const stripe=new Stripe('sk_test_template_fixture');
  let current=Date.now(),accountCalls=0;
  const calls=[];
  const sessions=new Map();
  stripe.accounts.retrieve=async()=>{accountCalls++;return {id:merchant,object:'account',charges_enabled:true};};
  stripe.checkout.sessions.create=async (request,options)=>{
    calls.push({request,options});
    const id='cs_test_session'+calls.length;
    const price=request.line_items[0].price_data;
    const session={id,object:'checkout.session',mode:'payment',livemode:false,client_reference_id:request.client_reference_id,
      currency:price.currency,amount_subtotal:price.unit_amount,amount_total:price.unit_amount,metadata:request.metadata,
      status:'open',payment_status:'unpaid',expires_at:request.expires_at,success_url:request.success_url,cancel_url:request.cancel_url,
      url:'https://checkout.stripe.com/c/pay/'+id+'#fixture'};
    sessions.set(id,session);
    return structuredClone(session);
  };
  stripe.checkout.sessions.retrieve=async id=>structuredClone(sessions.get(id));
  const makeService=(extra={})=>source(database,{...env,...extra},stripe,()=>current);
  const service=makeService();
  function signed(type,object,fields={}) {
    const event={id:'evt_'+randomUUID(),object:'event',livemode:false,type,data:{object},...fields};
    const payload=JSON.stringify(event);
    return [Buffer.from(payload),stripe.webhooks.generateTestHeaderString({payload,secret})];
  }
  const checkout=async (owner='owner_a',id='atlas',key=randomUUID())=>service.checkout(owner,id,key,(await service.catalog()).termsVersion);
  const completed=()=>({...sessions.values().next().value,status:'complete',payment_status:'paid',payment_intent:'pi_fixture'});
  return {database,service,stripe,calls,sessions,signed,checkout,completed,makeService,tick:ms=>{current+=ms;},get accountCalls(){return accountCalls;}};
}

test('off and invalid or non-isolated configurations expose no prices and do not touch Stripe or storage', async t=>{
  for(const overrides of [{COMPASS_TEMPLATE_CHECKOUT_MODE:'off'},{COMPASS_TEMPLATE_TERMS_TEXT:''},{COMPASS_TEMPLATE_WEBSITE_PRICE_CENTS:'1'},
    {COMPASS_ACCOUNT_ORIGIN:'https://mycompass.world'}, {COMPASS_ACCOUNT_MODE:'production',COMPASS_TEMPLATE_CHECKOUT_MODE:'live',COMPASS_ACCOUNT_ORIGIN:'https://mycompass.world'}]) {
    const f=fixture(t,overrides);
    const catalog=await f.service.catalog();
    assert.deepEqual(Object.keys(catalog).sort(),['purchasesEnabled','templates']);
    assert.equal(catalog.purchasesEnabled,false);
    assert.ok(catalog.templates.every(item=>item.price===null&&!item.purchaseEnabled));
    await assert.rejects(f.checkout(),code('purchases_not_enabled'));
    assert.equal(f.accountCalls,0);
    assert.equal(f.database.prepare('SELECT name FROM sqlite_master').all().length,0);
  }
});

test('opened checkout verifies a real merchant and uses one server-priced hosted session across request retries',async t=>{
  const f=fixture(t);
  const catalog=await f.service.catalog();
  assert.equal(catalog.purchaseMode,'test');
  assert.equal(catalog.termsUrl,'/api/templates/terms');
  assert.equal(f.service.terms(),terms);
  assert.deepEqual(catalog.templates.map(x=>x.price.amountMinor),[2900,2900,2900,5900,5900,5900]);
  await assert.rejects(f.service.checkout('owner_a','pulse',randomUUID(),'stale'),code('template_terms_changed'));
  const key=randomUUID();
  const sessions=await Promise.all([f.checkout('owner_a','pulse',key),f.checkout('owner_a','pulse'),f.checkout('owner_a','pulse',key)]);
  assert.ok(sessions.every(x=>x.url===sessions[0].url));
  assert.equal(f.calls.length,1);
  assert.equal(f.accountCalls,1);
  const {request,options}=f.calls[0];
  assert.equal(request.line_items[0].price_data.unit_amount,5900);
  assert.equal(request.line_items[0].quantity,1);
  assert.equal(request.success_url,origin+'/?template=pulse&purchase=success');
  assert.equal(request.cancel_url,origin+'/?template=pulse&purchase=cancel');
  assert.equal(request.metadata.compass_template_terms,catalog.termsVersion);
  assert.deepEqual(request.metadata,request.payment_intent_data.metadata);
  assert.match(options.idempotencyKey,/^compass:template:tp_/);
  assert.deepEqual(await f.service.status('owner_a','pulse'),{owned:false,status:'open'});
  assert.deepEqual(await f.service.status('owner_b','pulse'),{owned:false,status:'available'});
  assert.equal(await f.service.purchaseLicense('owner_a','pulse'),null);
  await assert.rejects(f.checkout('owner_a','atlas',key),code('template_checkout_key_conflict'));
});

test('only an authentic bound paid session activates owner downloads, once, including when sales pause',async t=>{
  const f=fixture(t);
  await f.checkout();
  const paid=f.completed();
  const bad=f.signed('checkout.session.completed',paid);
  await assert.rejects(f.service.webhook(Buffer.from(bad[0].toString()+' '),bad[1]),code('invalid_template_webhook_signature'));
  await assert.rejects(f.service.webhook(...f.signed('checkout.session.completed',paid,{account:'acct_other'})),code('invalid_template_webhook_event'));
  await assert.rejects(f.service.webhook(...f.signed('checkout.session.completed',{...paid,amount_total:1})),code('template_checkout_mismatch'));
  await assert.rejects(f.service.webhook(...f.signed('checkout.session.completed',{...paid,id:'cs_test_unrelated'})),code('template_checkout_mismatch'));
  await f.service.webhook(...f.signed('checkout.session.completed',{...paid,payment_status:'unpaid'}));
  assert.equal(await f.service.purchaseLicense('owner_a','atlas'),null);
  const paused=f.makeService({COMPASS_TEMPLATE_CHECKOUT_MODE:'off',COMPASS_TEMPLATE_TERMS_TEXT:'Changed terms'});
  const pausedCatalog=await paused.catalog();
  assert.equal(pausedCatalog.purchasesEnabled,false);
  assert.equal(pausedCatalog.ownedDownloads,true);
  const accepted=f.signed('checkout.session.async_payment_succeeded',paid);
  await paused.webhook(...accepted);
  await paused.webhook(...accepted);
  await paused.webhook(...f.signed('checkout.session.completed',paid));
  assert.deepEqual(await paused.status('owner_a','atlas'),{owned:true,status:'paid'});
  assert.equal(await paused.purchaseLicense('owner_a','atlas'),terms);
  assert.equal(await paused.purchaseLicense('owner_b','atlas'),null);
  assert.equal(await paused.purchaseLicense('owner_a','pulse'),null);
  assert.deepEqual(await f.checkout(),{owned:true});
  assert.equal(f.calls.length,1);
  const production=f.makeService({COMPASS_ACCOUNT_MODE:'production',COMPASS_ACCOUNT_ORIGIN:'https://mycompass.world'});
  assert.equal(await production.purchaseLicense('owner_a','atlas'),null);
});

test('a signable full refund delivered before checkout completion removes delivery permanently',async t=>{
  const f=fixture(t);
  await f.checkout();
  const paid=f.completed();
  const refund={id:'ch_fixture',object:'charge',livemode:false,payment_intent:paid.payment_intent,amount:2900,amount_refunded:2900,currency:'usd',
    metadata:paid.metadata,refunded:true};
  await f.service.webhook(...f.signed('charge.refunded',refund));
  await f.service.webhook(...f.signed('checkout.session.completed',paid));
  assert.deepEqual(await f.service.status('owner_a','atlas'),{owned:false,status:'refunded'});
  assert.equal(await f.service.purchaseLicense('owner_a','atlas'),null);
});

test('a dispute revokes paid source without a second charge or a duplicate event restoring it',async t=>{
  const f=fixture(t);
  await f.checkout();
  const paid=f.completed();
  await f.service.webhook(...f.signed('checkout.session.completed',paid));
  f.stripe.charges.retrieve=async id=>({id,object:'charge',livemode:false,payment_intent:paid.payment_intent,amount:2900,currency:'usd',metadata:paid.metadata});
  await f.service.webhook(...f.signed('charge.dispute.created',{charge:'ch_fixture',livemode:false}));
  await f.service.webhook(...f.signed('checkout.session.completed',paid));
  assert.deepEqual(await f.service.status('owner_a','atlas'),{owned:false,status:'disputed'});
  await assert.rejects(f.checkout(),code('template_purchase_disputed'));
  assert.equal(f.calls.length,1);
});

test('expired sessions require provider confirmation and a new request key before creating a new one',async t=>{
  const f=fixture(t);
  const key=randomUUID();
  await f.checkout('owner_a','atlas',key);
  f.tick(3_600_001);
  await assert.rejects(f.checkout(),code('template_checkout_pending'));
  assert.equal(f.calls.length,1);
  f.sessions.values().next().value.status='expired';
  await assert.rejects(f.checkout('owner_a','atlas',key),code('template_checkout_retry_required'));
  await assert.rejects(f.checkout('owner_a','atlas',key),code('template_checkout_retry_required'));
  assert.match((await f.checkout()).url,/cs_test_session2/);
  assert.equal(f.calls.length,2);
});

test('wrong merchant cannot bind the database or repoint an existing purchase ledger',async t=>{
  const f=fixture(t,{COMPASS_TEMPLATE_STRIPE_ACCOUNT_ID:'acct_WrongMerchant'});
  assert.equal((await f.service.catalog()).purchasesEnabled,false);
  assert.equal(f.database.prepare('SELECT name FROM sqlite_master').all().length,0);
  const original=f.makeService({COMPASS_TEMPLATE_STRIPE_ACCOUNT_ID:merchant});
  const policy=await original.catalog();
  assert.equal(policy.purchasesEnabled,true);
  f.stripe.accounts.retrieve=async()=>({id:'acct_WrongMerchant',object:'account'});
  const wrong=f.makeService();
  assert.equal((await wrong.catalog()).purchasesEnabled,false);
  assert.equal(f.database.prepare('SELECT merchant FROM template_checkout_binding').get().merchant,merchant);
});
