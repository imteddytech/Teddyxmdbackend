const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const config = require('./config');

const app = express();
const PORT = process.env.PORT || config.PORT || 3000;
const HEROKU_API = 'https://api.heroku.com';
const PAYSTACK_API = 'https://api.paystack.co';
const DEPLOY_COST = Number(config.DEPLOY_COST_COINS || 10);
const KES_PER_10_COINS = Number(config.KES_PER_10_COINS || 50);
const USD_PER_10_COINS = Number(config.USD_PER_10_COINS || 0.4);
const USD_MINIMUM = Number(config.PAYSTACK_USD_MINIMUM || 0.4);

// Binance Pay MANUAL - no Binance API. User sends USDT to UID/Email, uploads receipt, admin approves on Telegram. Approval NEVER expires.
const BINANCE_PAY_ENABLED = true;
const BINANCE_PAY_COMING_SOON = false;
const BINANCE_PAY_UID = config.BINANCE_PAY_UID || config.BINANCE_PAY_ID || '';
const BINANCE_PAY_EMAIL = config.BINANCE_PAY_EMAIL || '';
const MPESA_MANUAL_ENABLED = true;
const MPESA_RECEIVER_PHONE = config.MPESA_RECEIVER_PHONE || '254799963583';
const MPESA_RECEIVER_NAME = config.MPESA_RECEIVER_NAME || 'Wycliffe Kibet';
const TELEGRAM_BOT_TOKEN = config.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_ADMIN_CHAT_ID = config.TELEGRAM_ADMIN_CHAT_ID || '';

// Allowed env vars — ONLY for TEDDY-XMD, full app.json 26 vars
const ALLOWED_ENV_KEYS = [
  'SESSION_ID',
  'BOT_MODE','ANTIDELETE_MODE','STATUS_MODE','ANTILINK_ACTION','PREFIX','OWNER_NUMBER','TIMEZONE',
  'AUTOSTATUSVIEW','AUTOREACTSTATUS','AUTOREACTSTATUS_EMOJI','AUTOREACTSTATUS_RANDOM',
  'BOT_NAME','AUTOREAD','AUTOREACT','ANTIEDIT_MODE','ANTIDELETE_STATUS','ALWAYS_ONLINE',
  'FONT_STYLE','READ_RECEIPTS','AUTOREAD_MODE','AUTO_BIO','AUTO_STICKER',
  'AUTO_TYPING','AUTO_RECORDING','AUTO_RECORDTYPE'
];
function buildEnvOverrides(supplied){
  const overrides = {};
  const boolKeys = ['AUTOSTATUSVIEW','AUTOREACTSTATUS','AUTOREACTSTATUS_RANDOM','AUTOREAD','AUTOREACT','ANTIDELETE_STATUS','ALWAYS_ONLINE','AUTO_BIO','AUTO_STICKER','AUTO_TYPING','AUTO_RECORDING','AUTO_RECORDTYPE'];
  for(const key of ALLOWED_ENV_KEYS){
    let v = supplied[key];
    if(v===undefined||v===null) continue;
    v = String(v).trim();
    if(v==='') continue;
    if(key==='OWNER_NUMBER' && !/^\d{7,15}$/.test(v)) throw Object.assign(new Error('OWNER_NUMBER must be digits only with country code, e.g. 254799963583'),{status:400});
    if(key==='PREFIX' && v.length>5) throw Object.assign(new Error('PREFIX must be 1-5 characters.'),{status:400});
    if(key==='BOT_MODE' && !['public','private','group','pm','self'].includes(v.toLowerCase())) throw Object.assign(new Error('BOT_MODE must be public, private, group, pm or self.'),{status:400});
    if(boolKeys.includes(key) && !['true','false'].includes(v.toLowerCase())) throw Object.assign(new Error(key+' must be true or false.'),{status:400});
    if(key==='ANTIDELETE_MODE' && !['off','chat','private'].includes(v.toLowerCase())) throw Object.assign(new Error('ANTIDELETE_MODE must be off, chat or private.'),{status:400});
    if(key==='ANTIEDIT_MODE' && !['off','chat','private'].includes(v.toLowerCase())) throw Object.assign(new Error('ANTIEDIT_MODE must be off, chat or private.'),{status:400});
    if(key==='STATUS_MODE' && !['off','typing','recording','recordtype'].includes(v.toLowerCase())) throw Object.assign(new Error('STATUS_MODE must be off, typing, recording or recordtype.'),{status:400});
    if(key==='ANTILINK_ACTION' && !['off','delete','kick'].includes(v.toLowerCase())) throw Object.assign(new Error('ANTILINK_ACTION must be off, delete or kick.'),{status:400});
    if(key==='READ_RECEIPTS' && !['off','all','read'].includes(v.toLowerCase())) throw Object.assign(new Error('READ_RECEIPTS must be off, all or read.'),{status:400});
    if(key==='AUTOREAD_MODE' && !['off','all','private','group'].includes(v.toLowerCase())) throw Object.assign(new Error('AUTOREAD_MODE must be off, all, private or group.'),{status:400});
    overrides[key]=v;
  }
  return overrides;
}

mongoose.set('strictQuery', true);
const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  emailVerified: { type: Boolean, default: true },
  emailOtpHash: { type: String, default: null },
  emailOtpExpiresAt: { type: Date, default: null },
  emailOtpAttempts: { type: Number, default: 0 },
  emailOtpLastSentAt: { type: Date, default: null },
  passwordResetTokenHash: { type: String, default: null },
  passwordResetExpiresAt: { type: Date, default: null },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  coins: { type: Number, default: 0, min: 0 },
  trialClaimedAt: { type: Date, default: null },
  trialEndsAt: { type: Date, default: null },
  referralCode: { type: String, unique: true, sparse: true, uppercase: true },
  referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  referralRewardedAt: { type: Date, default: null },
  activationEmailStage: { type: Number, default: 0 },
  activationEmailOptIn: { type: Boolean, default: false },
  activationEmailOptOut: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const deploymentSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  appName: { type: String, required: true, unique: true, lowercase: true, trim: true },
  botName: { type: String, required: true },
  repoUrl: { type: String, required: true },
  repoOwner: String, repoName: String, branch: { type: String, default: 'main' },
  setupId: String, buildId: String, status: { type: String, default: 'queued' }, statusMessage: String, firstRunningAt: Date,
  coinsCharged: { type: Number, default: DEPLOY_COST }, chargedAt: { type: Date, default: Date.now }, refunded: { type: Boolean, default: false },
  plan: { type: String, enum: ['trial','monthly','premium'], default: 'monthly' }, expiresAt: { type: Date, default: null, index: true },
  createdAt: { type: Date, default: Date.now }, updatedAt: { type: Date, default: Date.now }, deletedAt: Date
}, { versionKey: false });
const paymentSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reference: { type: String, required: true, unique: true },
  coins: { type: Number, required: true }, amountMinor: { type: Number, required: true },
  currency: { type: String, enum: ['KES', 'USD', 'BINANCE_USD'], required: true },
  provider: { type: String, enum: ['paystack', 'binance-pay', 'mpesa-manual'], default: 'paystack' },
  status: { type: String, default: 'pending' }, credited: { type: Boolean, default: false },
  authorizationUrl: String,
  receiptImage: String, receiptUploadedAt: Date, adminNote: String,
  binanceUid: String, binanceEmail: String, country: String, customerPaymentRef: String,
  createdAt: { type: Date, default: Date.now }, paidAt: Date
}, { versionKey: false });
const walletTransactionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: { type: String, required: true }, delta: { type: Number, required: true },
  balanceAfter: { type: Number, required: true }, reference: { type: String, default: null },
  description: { type: String, default: '' }, createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const botSuggestionSchema = new mongoose.Schema({
  userId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true,index:true},
  name:{type:String,required:true,trim:true,maxlength:60},
  repoUrl:{type:String,required:true,trim:true,maxlength:500},
  pairingUrl:{type:String,required:true,trim:true,maxlength:500},
  profileUrl:{type:String,trim:true,maxlength:500,default:''},
  description:{type:String,trim:true,maxlength:300,default:''},
  branch:{type:String,trim:true,maxlength:80,default:'main'},
  sessionEnvKey:{type:String,enum:['SESSION_ID','SESSION'],default:'SESSION_ID'},
  status:{type:String,enum:['pending','approved','rejected'],default:'pending',index:true},
  approvedBotId:{type:String,default:''}, adminNote:{type:String,default:''},
  createdAt:{type:Date,default:Date.now}, reviewedAt:Date
},{versionKey:false});
const BotSuggestion = mongoose.model('BotSuggestion',botSuggestionSchema);
const User = mongoose.model('User', userSchema);
const Deployment = mongoose.model('Deployment', deploymentSchema);
const Payment = mongoose.model('Payment', paymentSchema);
const WalletTransaction = mongoose.model('WalletTransaction', walletTransactionSchema);
const promoCodeSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true, index: true },
  coins: { type: Number, required: true, min: 1, max: 1000000 },
  status: { type: String, enum: ['active', 'claimed', 'revoked'], default: 'active', index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  claimedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  claimedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const PromoCode = mongoose.model('PromoCode', promoCodeSchema);
// A shared promo code may be redeemed by many customers, but only once per normalized email.
// The compound unique index is the final concurrency guard against duplicate credits.
const promoRedemptionSchema = new mongoose.Schema({
  promoCodeId: { type: mongoose.Schema.Types.ObjectId, ref: 'PromoCode', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  coins: { type: Number, required: true, min: 1 },
  redeemedAt: { type: Date, default: Date.now }
}, { versionKey: false });
promoRedemptionSchema.index({ promoCodeId: 1, email: 1 }, { unique: true });
const PromoRedemption = mongoose.model('PromoRedemption', promoRedemptionSchema);
const supportTicketSchema = new mongoose.Schema({
  ticketNumber:{type:String,required:true,unique:true,index:true}, userId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true,index:true},
  subject:{type:String,required:true,trim:true,maxlength:120}, status:{type:String,enum:['open','waiting_user','closed','pending','resolved'],default:'open',index:true},
  messages:[{sender:{type:String,enum:['user','admin','system'],required:true},body:{type:String,required:true,maxlength:4000},createdAt:{type:Date,default:Date.now},broadcastId:{type:String},clientMessageId:{type:String},replyToMessageId:{type:String},readByAdmin:{type:Boolean,default:false},readByCustomer:{type:Boolean,default:false}}],
  createdAt:{type:Date,default:Date.now},updatedAt:{type:Date,default:Date.now}
},{versionKey:false});
const SupportTicket=mongoose.model('SupportTicket',supportTicketSchema);

// Growth features: referral attribution, one-time rewards, and opt-out-aware email reminders.
const REFERRAL_REWARD_COINS = 10;
const APP_BASE_URL = String(config.PUBLIC_URL || 'https://teddyxmd.new.tg').replace(/\/$/, '');
let mailTransport = null;
function getMailTransport(){
  if(!config.SMTP_HOST || !config.SMTP_USER || !config.SMTP_PASS) return null;
  if(!mailTransport) mailTransport = nodemailer.createTransport({
    host: config.SMTP_HOST, port: Number(config.SMTP_PORT || 587),
    secure: String(config.SMTP_SECURE || 'false').toLowerCase() === 'true',
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000
  });
  return mailTransport;
}
function hashEmailOtp(email, code){
  return crypto.createHmac('sha256', config.SESSION_SECRET).update(`email-otp:${String(email).toLowerCase()}:${code}`).digest('hex');
}
function hashPasswordResetToken(token){ return crypto.createHmac('sha256', config.SESSION_SECRET).update(`password-reset:${token}`).digest('hex'); }
async function sendPasswordResetEmail(user, link){
  const transport=getMailTransport();
  if(!transport) throw Object.assign(new Error('Email delivery is not configured yet.'),{status:503});
  const safeName=String(user.name||'there').replace(/[<>\"']/g,'');
  await transport.sendMail({from:config.SMTP_FROM||config.SMTP_USER,to:user.email,subject:'Reset your TEDDY TECH password',text:`Hello ${safeName},\n\nUse this link to reset your TEDDY TECH password. It expires in 30 minutes:\n${link}\n\nIf you did not request this, ignore this email.`,html:`<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;color:#172033"><h2 style="color:#2563eb">TEDDY TECH BOT DEPLOYER</h2><p>Hello ${safeName},</p><p>We received a request to reset your password.</p><p><a href="${link}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:13px 20px;border-radius:9px;font-weight:bold">Reset password</a></p><p>This link expires in <b>30 minutes</b>. If you did not request this, ignore this email.</p></div>`});
}
async function sendEmailOtp(user, code){
  const transport=getMailTransport();
  if(!transport) throw Object.assign(new Error('Email delivery is not configured yet. Please contact support.'),{status:503});
  const safeName=String(user.name||'there').replace(/[<>\"']/g,'');
  await transport.sendMail({
    from:config.SMTP_FROM||config.SMTP_USER, to:user.email,
    subject:'Verify your TEDDY TECH account',
    text:`Hello ${safeName},\n\nYour TEDDY TECH verification code is ${code}. It expires in 10 minutes. If you did not create this account, you can ignore this email.`,
    html:`<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;color:#172033"><h2 style="color:#2563eb">TEDDY TECH BOT DEPLOYER</h2><p>Hello ${safeName},</p><p>Use this code to verify your email address:</p><div style="font-size:32px;font-weight:800;letter-spacing:8px;background:#eff6ff;padding:18px;text-align:center;border-radius:12px">${code}</div><p>This code expires in <b>10 minutes</b>. Do not share it with anyone.</p><p>If you did not create this account, ignore this email.</p></div>`
  });
}
async function issueEmailOtp(user){
  const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
  user.emailOtpHash=hashEmailOtp(user.email,code); user.emailOtpExpiresAt=new Date(Date.now()+10*60*1000); user.emailOtpAttempts=0; user.emailOtpLastSentAt=new Date();
  await user.save(); await sendEmailOtp(user,code);
}
function makeReferralCode(){ return 'TEDDY' + crypto.randomBytes(4).toString('hex').toUpperCase(); }
async function assignReferralCode(user){
  if(user.referralCode) return user.referralCode;
  for(let i=0;i<5;i++){
    const code=makeReferralCode();
    try{
      const updated=await User.findOneAndUpdate({_id:user._id,$or:[{referralCode:{$exists:false}},{referralCode:null},{referralCode:''}]},{$set:{referralCode:code}},{new:true});
      if(updated){user.referralCode=updated.referralCode;return updated.referralCode;}
      const fresh=await User.findById(user._id).select('referralCode');
      if(fresh?.referralCode){user.referralCode=fresh.referralCode;return fresh.referralCode;}
    }catch(e){ if(e?.code!==11000) throw e; }
  }
  throw new Error('Could not allocate a unique referral code.');
}
function emailOptOutToken(userId){
  const id=String(userId); const sig=crypto.createHmac('sha256',config.SESSION_SECRET).update(`email-optout:${id}`).digest('hex');
  return `${id}.${sig}`;
}
function verifyEmailOptOutToken(token){
  const [id,sig]=String(token||'').split('.');
  if(!mongoose.isValidObjectId(id)||!sig||! /^[a-f0-9]{64}$/i.test(sig)) return null;
  const expected=crypto.createHmac('sha256',config.SESSION_SECRET).update(`email-optout:${id}`).digest('hex');
  const a=Buffer.from(sig,'hex'),b=Buffer.from(expected,'hex');
  return a.length===b.length&&crypto.timingSafeEqual(a,b)?id:null;
}
async function sendActivationReminder(user,stage){
  const transport=getMailTransport();
  if(!transport) return false;
  const subject=stage===1?'Your TEDDY TECH bot deployment is one step away':'Need help launching your WhatsApp bot?';
  const hasCoins=Number(user.coins||0)>0;
  const intro=hasCoins
    ? (stage===1?'Your Teddy Coins are waiting in your wallet. Choose a supported bot and complete your first deployment when you are ready.':'You still have Teddy Coins available. If you got stuck with SESSION_ID pairing, bot configuration, or deployment, our support team can help.')
    : (stage===1?'Your TEDDY TECH account is ready. Add Teddy Coins to your wallet and deploy a supported WhatsApp bot when you are ready.':'Need a hand getting started? Top up your wallet and our support team can help with SESSION_ID pairing or deployment setup.');
  const link=`${APP_BASE_URL}/`;
  const optout=`${APP_BASE_URL}/email/unsubscribe?token=${encodeURIComponent(emailOptOutToken(user._id))}`;
  const safeName=String(user.name||'there').replace(/[<>"']/g,'');
  await transport.sendMail({
    from: config.SMTP_FROM || config.SMTP_USER,
    to: user.email, subject,
    text:`Hello ${safeName},\n\n${intro}\n\n10 Teddy Coins = KSh 50. New accounts receive one free 24-hour trial; after that, hosting is 10 coins for 30 days or 20 coins for 60 days.\n\nOpen TEDDY TECH: ${link}\nSupport: ${config.SUPPORT_WHATSAPP || '254799963583'}\n\nStop these account activation emails: ${optout}`,
    html:`<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;color:#172033"><h2 style="color:#2563eb">TEDDY TECH BOT DEPLOYER</h2><p>Hello ${safeName},</p><p>${intro}</p><p><b>10 Teddy Coins = KSh 50</b><br>One free 24-hour trial per account, then 10 coins for 30 days or 20 coins for 60 days.</p><p><a href="${link}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:13px 20px;border-radius:9px;font-weight:bold">Open TEDDY TECH</a></p><p>Need help? Contact support on WhatsApp: ${config.SUPPORT_WHATSAPP || '254799963583'}.</p><hr><small>You received this account activation reminder because you registered on TEDDY TECH. <a href="${optout}">Unsubscribe</a>.</small></div>`
  });
  return true;
}
async function processActivationReminders(){
  if(!getMailTransport()) return;
  const now=Date.now();
  // Stage 1 at 24h; stage 2 at 72h. Only users without a successful paid top-up are eligible.
  const candidates=await User.find({role:'user',activationEmailOptIn:true,activationEmailOptOut:{$ne:true},activationEmailStage:{$lt:2},createdAt:{$lte:new Date(now-24*60*60*1000)}}).sort({createdAt:1}).limit(50);
  for(const candidate of candidates){
    try{
      const paidTopUp=await Payment.findOne({userId:candidate._id,status:'success',credited:true,paidAt:{$ne:null}}).sort({paidAt:1}).select('paidAt');
      const completedPaidDeployment=paidTopUp?await Deployment.exists({userId:candidate._id,firstRunningAt:{$ne:null},refunded:false,chargedAt:{$gte:paidTopUp.paidAt}}):false;
      if(completedPaidDeployment) continue;
      const stage=candidate.activationEmailStage===0?1:2;
      const age=now-new Date(candidate.createdAt).getTime();
      if(stage===2&&age<72*60*60*1000) continue;
      // Claim the stage before sending so overlapping dynos do not send duplicates.
      const claimed=await User.findOneAndUpdate({_id:candidate._id,activationEmailStage:candidate.activationEmailStage,activationEmailOptIn:true,activationEmailOptOut:{$ne:true}},{$inc:{activationEmailStage:1}},{new:true});
      if(!claimed) continue;
      try{ await sendActivationReminder(claimed,stage); }
      catch(e){ await User.updateOne({_id:claimed._id,activationEmailStage:stage},{$set:{activationEmailStage:stage-1}}); console.error('Activation email failed:',claimed.email,e.message); }
    }catch(e){ console.error('Activation reminder processing failed:',e.message); }
  }
}
async function awardReferralForFirstSuccessfulDeployment(deployment){
  if(!deployment || deployment.refunded || Number(deployment.coinsCharged||0)<DEPLOY_COST) return false;
  // A paid top-up must exist before this deployment was charged; promo-only deployments do not qualify.
  const paidTopUp=await Payment.findOne({userId:deployment.userId,status:'success',credited:true,paidAt:{$ne:null}}).sort({paidAt:1}).select('paidAt');
  if(!paidTopUp || new Date(deployment.chargedAt||deployment.createdAt)<new Date(paidTopUp.paidAt)) return false;
  const session=await mongoose.startSession(); let awarded=false;
  try{
    await session.withTransaction(async()=>{
      const referred=await User.findOneAndUpdate({_id:deployment.userId,referredBy:{$ne:null},referralRewardedAt:null},{$set:{referralRewardedAt:new Date()}},{new:true,session});
      if(!referred) return;
      const referrer=await User.findByIdAndUpdate(referred.referredBy,{$inc:{coins:REFERRAL_REWARD_COINS}},{new:true,session});
      if(!referrer) throw new Error('Referral owner no longer exists.');
      await WalletTransaction.create([{userId:referrer._id,type:'referral_reward',delta:REFERRAL_REWARD_COINS,balanceAfter:referrer.coins,reference:String(referred._id),description:`Referral reward: ${referred.email} completed their first successful paid deployment`}],{session});
      awarded=true;
    });
  }finally{ await session.endSession(); }
  return awarded;
}


app.set('trust proxy', 1);
// Lightweight health check for Heroku/router monitoring.
app.get('/health', (req,res) => res.status(200).json({ ok:true, service:'teddy-tech-deployer' }));
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '10mb', verify: (req, res, buffer) => { if (req.originalUrl.startsWith('/api/payments/webhook') || req.originalUrl.startsWith('/api/binance-pay/webhook')) req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  name: 'teddy_deployer_sid', secret: config.SESSION_SECRET, resave: false, saveUninitialized: false,
  store: config.MONGODB_URI ? MongoStore.create({ mongoUrl: config.MONGODB_URI, collectionName: 'sessions', ttl: 8*60*60 }) : undefined,
  cookie: { httpOnly: true, sameSite: 'lax', secure: (config.NODE_ENV || process.env.NODE_ENV) === 'production', maxAge: 8*60*60*1000 }
}));
const authLimiter = rateLimit({ windowMs: 15*60*1000, limit: 15, standardHeaders: true, legacyHeaders: false });
app.use(['/api/login', '/api/register', '/api/verify-email', '/api/resend-verification', '/api/password/forgot', '/api/password/reset'], authLimiter);
app.use('/api/payments/initialize', rateLimit({ windowMs: 10*60*1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
app.use('/api/binance-pay/initialize', rateLimit({ windowMs: 10*60*1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
function asyncRoute(fn){ return (req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next); }
async function requireAuth(req,res,next){
  try{
    if(!req.session?.userId) return res.status(401).json({error:'Please sign in to continue.'});
    const user = await User.findById(req.session.userId).select('-passwordHash -emailOtpHash');
    if(!user){ req.session.destroy(()=>{}); return res.status(401).json({error:'Your account session has expired. Please sign in again.'}); }
    req.user=user; next();
  }catch(e){ next(e); }
}
function requireAdmin(req,res,next){ if(req.user?.role==='admin') return next(); return res.status(403).json({error:'Administrator access required.'}); }
function sendError(res,error){ console.error('API error:',error.message); const status=error.status&&error.status>=400&&error.status<500?error.status:500; res.status(status).json({error:error.message||'Unexpected server error'}); }
const HEROKU_HEADERS = { Authorization:`Bearer ${config.HEROKU_API_KEY}`, Accept:'application/vnd.heroku+json; version=3', 'Content-Type':'application/json' };
async function heroku(pathname,options={}){
  if(!config.HEROKU_API_KEY||String(config.HEROKU_API_KEY).includes('PASTE_YOUR')){ const e=new Error('Set HEROKU_API_KEY in your Heroku Config Vars.'); e.status=503; throw e; }
  const response=await fetch(`${HEROKU_API}${pathname}`,{...options,headers:{...HEROKU_HEADERS,...(options.headers||{})}});
  const raw=await response.text(); let data={}; try{ data=raw?JSON.parse(raw):{}; }catch{ data={message:raw}; }
  if(!response.ok){ const e=new Error(data.message||data.error||`Heroku API returned ${response.status}`); e.status=response.status; throw e; }
  return data;
}
// Expired bot hosting is removed from Heroku automatically. Failed deletes remain due for retry.
let expirySweepRunning = false;
async function processExpiredDeployments(){
  if(expirySweepRunning || !mongoose.connection.readyState) return;
  expirySweepRunning = true;
  try{
    const expired = await Deployment.find({status:{$ne:'deleted'}, expiresAt:{$ne:null,$lte:new Date()}}).limit(50);
    for(const d of expired){
      if((config.PROTECTED_APP_NAMES||[]).includes(d.appName)) continue;
      try{
        await heroku(`/apps/${encodeURIComponent(d.appName)}`,{method:'DELETE'});
        d.status='deleted'; d.deletedAt=new Date(); d.updatedAt=new Date(); d.statusMessage='Hosting period expired; application automatically deleted.'; await d.save();
      }catch(e){
        if(e.status===404){ d.status='deleted'; d.deletedAt=new Date(); d.updatedAt=new Date(); d.statusMessage='Application was already absent after hosting expiry.'; await d.save(); }
        else console.error(`Automatic expiry failed for ${d.appName}:`,e.message);
      }
    }
  }catch(e){ console.error('Expiry sweep failed:',e.message); }
  finally{ expirySweepRunning=false; }
}
function getPublicBase(req){ if(config.PUBLIC_URL) return String(config.PUBLIC_URL).replace(/\/$/,''); return `${req.protocol}://${req.get('host')}`; }
function parseGithubRepo(value){
  let parsed; try{ parsed=new URL(String(value||'').trim()); }catch{ throw Object.assign(new Error('Enter a valid public GitHub repository URL.'),{status:400}); }
  if(parsed.hostname.toLowerCase()!=='github.com'||!['https:','http:'].includes(parsed.protocol)) throw Object.assign(new Error('Only public GitHub repository URLs are supported.'),{status:400});
  const parts=parsed.pathname.split('/').filter(Boolean);
  if(parts.length<2) throw Object.assign(new Error('GitHub URL must look like https://github.com/owner/repository.'),{status:400});
  const owner=parts[0]; const repo=parts[1].replace(/\.git$/i,'');
  if(!/^[A-Za-z0-9_.-]{1,100}$/.test(owner)||!/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) throw Object.assign(new Error('The GitHub repository URL is not valid.'),{status:400});
  return {owner,repo,url:`https://github.com/${owner}/${repo}`};
}
function repoSource(repo,branch){
  const safeBranch=String(branch||'main').trim();
  if(!safeBranch||safeBranch.length>200||safeBranch.includes('..')) throw Object.assign(new Error('Enter a valid Git branch name.'),{status:400});
  return { owner:repo.owner, repo:repo.repo, url:repo.url, branch:safeBranch, tarball:`https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/refs/heads/${encodeURIComponent(safeBranch)}`, rawManifest:`https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${encodeURIComponent(safeBranch)}/app.json` };
}
function normalizeHerokuAppName(v){ return String(v||'').trim().toLowerCase(); }
function validateHerokuAppName(n){ return /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/.test(n); }
async function herokuAppNameAvailable(name){ try{ await heroku(`/apps/${encodeURIComponent(name)}`); return false; }catch(e){ if(e.status===404) return true; throw e; } }
function normalizeAppPrefix(value){ let p=String(value||config.DEFAULT_HEROKU_APP_PREFIX||'teddyxhost').trim().toLowerCase().replace(/[^a-z0-9-]/g,'').replace(/^-+/,'').replace(/-+$/,''); if(!p||!/^[a-z]/.test(p)) p='teddyxhost'; return p.slice(0,20); }
async function getManifest(repoUrl,branch){
  const repo=parseGithubRepo(repoUrl); const info=repoSource(repo,branch);
  const response=await fetch(info.rawManifest,{headers:{'User-Agent':'TEDDY-TECH-BOT-DEPLOYER'}});
  if(!response.ok){ const e=new Error(response.status===404?'This repository does not contain app.json on the selected branch.':`GitHub could not load app.json (${response.status}).`); e.status=response.status===404?400:502; throw e; }
  let manifest; try{ manifest=await response.json(); }catch{ throw Object.assign(new Error('The repository app.json is not valid JSON.'),{status:400}); }
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)) throw Object.assign(new Error('The repository app.json is invalid.'),{status:400});
  const env={}; for(const [key,spec] of Object.entries(manifest.env||{})){ env[key]={description:typeof spec==='string'?spec:(spec?.description||''),required:typeof spec==='object'&&spec!==null?spec.required===true:false,value:typeof spec==='object'&&spec!==null&&typeof spec.value==='string'?spec.value:'',generator:!!(typeof spec==='object'&&spec?.generator)}; }
  return {info,manifest:{name:manifest.name||repo.repo,description:manifest.description||'',env}};
}
async function paystackRequest(pathname,options={}){
  if(!config.PAYSTACK_SECRET_KEY||String(config.PAYSTACK_SECRET_KEY).includes('PASTE_YOUR')){ const e=new Error('Paystack is not configured yet. Add PAYSTACK_SECRET_KEY to Heroku Config Vars.'); e.status=503; throw e; }
  const response=await fetch(`${PAYSTACK_API}${pathname}`,{...options,headers:{Authorization:`Bearer ${config.PAYSTACK_SECRET_KEY}`,'Content-Type':'application/json',...(options.headers||{})}});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.status===false){ const e=new Error(data.message||`Paystack returned ${response.status}`); e.status=response.status||502; throw e; }
  return data.data;
}
function isBinancePayConfigured(){ return Boolean(BINANCE_PAY_UID || BINANCE_PAY_EMAIL); }
async function telegramApi(method, body, formData){
  if(!TELEGRAM_BOT_TOKEN) throw Object.assign(new Error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN in Heroku Config Vars.'),{status:503});
  const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method:'POST',
    headers: formData ? undefined : {'Content-Type':'application/json'},
    body: formData || JSON.stringify(body || {})
  });
  const result = await response.json().catch(()=>({}));
  if(!response.ok || result.ok !== true){
    const message = result.description || `Telegram ${method} failed (HTTP ${response.status}).`;
    console.error('Telegram API error:', method, message);
    throw Object.assign(new Error(message),{status:502});
  }
  return result.result;
}
async function sendTelegramMessage(chatId, text, replyMarkup){
  if(!chatId) throw Object.assign(new Error('Set TELEGRAM_ADMIN_CHAT_ID in Heroku Config Vars.'),{status:503});
  return telegramApi('sendMessage',{chat_id:chatId,text,parse_mode:'HTML',...(replyMarkup?{reply_markup:replyMarkup}:{})});
}
async function sendBinanceReceiptToTelegram(payment, user){
  if(!TELEGRAM_BOT_TOKEN || !TELEGRAM_ADMIN_CHAT_ID) return;
  const caption = `🧾 <b>New Binance Pay Receipt</b>\n\n👤 User: ${user.name} (${user.email})\n💰 Coins: ${payment.coins}\n💵 Amount: $${(payment.amountMinor/100).toFixed(2)} USDT\n🔖 Ref: <code>${payment.reference}</code>\n⏳ Status: Pending - Waiting for Approval\n\nTap APPROVE to add coins, REJECT to decline. This never expires.`;
  const replyMarkup = { inline_keyboard: [[ { text:'✅ APPROVE', callback_data:`bn_approve:${payment.reference}` }, { text:'❌ REJECT', callback_data:`bn_reject:${payment.reference}` } ]]};
  try{
    let imgBuffer = null;
    if(payment.receiptImage && payment.receiptImage.startsWith('data:image')){
      const base64 = payment.receiptImage.split(',')[1];
      imgBuffer = Buffer.from(base64, 'base64');
    }
    if(imgBuffer){
      const form = new FormData();
      form.append('chat_id', TELEGRAM_ADMIN_CHAT_ID);
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('reply_markup', JSON.stringify(replyMarkup));
      form.append('photo', new Blob([imgBuffer], {type:'image/jpeg'}), 'receipt.jpg');
      await telegramApi('sendPhoto',null,form);
    } else {
      await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID, caption, replyMarkup);
    }
  }catch(e){ console.error('Telegram receipt failed:', e.message); throw e; }
}

async function sendMpesaReceiptToTelegram(payment, user){
  if(!TELEGRAM_BOT_TOKEN || !TELEGRAM_ADMIN_CHAT_ID) return;
  const caption = `📱 <b>New M-Pesa Manual Payment</b>\n\n👤 User: ${user.name} (${user.email})\n🌍 Country: ${payment.country || 'Not specified'}\n💰 Coins: ${payment.coins}\n💵 Amount: KSh ${(payment.amountMinor/100).toFixed(2)}\n📞 Paid to: ${MPESA_RECEIVER_PHONE} (${MPESA_RECEIVER_NAME})\n🔖 Ref: <code>${payment.reference}</code>\n🧾 Customer transaction: <code>${payment.customerPaymentRef || 'Not provided'}</code>\n⏳ Pending manual verification.\n\nVerify the money in your M-Pesa statement before approving.`;
  const replyMarkup = { inline_keyboard: [[ { text:'✅ APPROVE', callback_data:`mp_approve:${payment.reference}` }, { text:'❌ REJECT', callback_data:`mp_reject:${payment.reference}` } ]]};
  try{
    if(payment.receiptImage && payment.receiptImage.startsWith('data:image')){
      const base64 = payment.receiptImage.split(',')[1];
      const imgBuffer = Buffer.from(base64, 'base64');
      const form = new FormData();
      form.append('chat_id', TELEGRAM_ADMIN_CHAT_ID);
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('reply_markup', JSON.stringify(replyMarkup));
      form.append('photo', new Blob([imgBuffer], {type:'image/jpeg'}), 'mpesa-receipt.jpg');
      await telegramApi('sendPhoto',null,form);
    } else {
      await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID, caption, replyMarkup);
    }
  }catch(e){ console.error('Telegram M-Pesa receipt failed:', e.message); throw e; }
}

async function addWalletCredit(paymentId,paystackData){
  const payment=await Payment.findById(paymentId); if(!payment||payment.credited) return false;
  if(paystackData.status!=='success') throw Object.assign(new Error('Payment has not been completed.'),{status:400});
  if(Number(paystackData.amount)!==Number(payment.amountMinor)||String(paystackData.currency).toUpperCase()!==payment.currency) throw Object.assign(new Error('Payment amount or currency does not match the pending order.'),{status:400});
  const user=await User.findById(payment.userId); if(!user||(paystackData.metadata?.user_id&&String(paystackData.metadata.user_id)!==String(payment.userId))) throw Object.assign(new Error('Payment metadata does not match this account.'),{status:400});
  const s=await mongoose.startSession(); let credited=false;
  try{ await s.withTransaction(async()=>{ const cur=await Payment.findOne({_id:payment._id,credited:false,status:'pending'}).session(s); if(!cur) return; const u=await User.findByIdAndUpdate(cur.userId,{$inc:{coins:cur.coins}},{new:true,session:s}); if(!u) throw new Error('Wallet account not found.'); cur.status='success'; cur.credited=true; cur.paidAt=new Date(); await cur.save({session:s}); await WalletTransaction.create([{userId:cur.userId,type:'purchase',delta:cur.coins,balanceAfter:u.coins,reference:cur.reference,description:`Purchased ${cur.coins} Teddy Coins through Paystack (${cur.currency})`}],{session:s}); credited=true; }); }finally{ await s.endSession(); }
  return credited;
}
async function creditPaymentByReference(reference,providerLabel){
  const payment=await Payment.findOne({reference}); if(!payment||payment.credited) return payment;
  const s=await mongoose.startSession();
  try{ await s.withTransaction(async()=>{ const cur=await Payment.findOne({_id:payment._id,credited:false,status:{$in:['pending','pending_receipt','awaiting_verification']}}).session(s); if(!cur) return; const u=await User.findByIdAndUpdate(cur.userId,{$inc:{coins:cur.coins}},{new:true,session:s}); if(!u) throw new Error('Wallet account not found.'); cur.status='success'; cur.credited=true; cur.paidAt=new Date(); await cur.save({session:s}); await WalletTransaction.create([{userId:cur.userId,type:'purchase',delta:cur.coins,balanceAfter:u.coins,reference:cur.reference,description:`Purchased ${cur.coins} Teddy Coins through ${providerLabel}`}],{session:s}); }); }finally{ await s.endSession(); }
  return Payment.findById(payment._id);
}
async function verifyPaystackReference(reference){
  const payment=await Payment.findOne({reference}); if(!payment) throw Object.assign(new Error('Payment reference was not found.'),{status:404});
  if(payment.credited) return payment;
  const data=await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`,{method:'GET'});
  if(data.status!=='success'){ payment.status=String(data.status||'failed'); await payment.save(); throw Object.assign(new Error('Paystack payment was not successful.'),{status:400}); }
  await addWalletCredit(payment._id,data); return Payment.findById(payment._id);
}
async function refundDeployment(deployment,reason){
  if(!deployment||deployment.refunded) return false;
  // A zero-cost trial must never create a coin refund.
  if(Number(deployment.coinsCharged||0)<=0){ deployment.status='failed'; deployment.statusMessage=reason||'Free-trial deployment failed.'; deployment.updatedAt=new Date(); await deployment.save(); return false; }
  const s=await mongoose.startSession(); let refunded=false;
  try{ await s.withTransaction(async()=>{ const cur=await Deployment.findOne({_id:deployment._id,refunded:false}).session(s); if(!cur) return; const u=await User.findByIdAndUpdate(cur.userId,{$inc:{coins:cur.coinsCharged||DEPLOY_COST}},{new:true,session:s}); if(!u) throw new Error('Cannot refund deployment: user wallet is missing.'); cur.refunded=true; cur.status='failed'; cur.statusMessage=reason||'Deployment failed; coins refunded.'; cur.updatedAt=new Date(); await cur.save({session:s}); await WalletTransaction.create([{userId:cur.userId,type:'deployment_refund',delta:cur.coinsCharged||DEPLOY_COST,balanceAfter:u.coins,reference:cur.appName,description:`Refund for failed deployment ${cur.appName}: ${reason||'deployment failed'}`}],{session:s}); refunded=true; }); }finally{ await s.endSession(); }
  return refunded;
}
app.get('/api/public-config',(req,res)=>{ const n=String(config.SUPPORT_WHATSAPP||'').replace(/\D/g,''); res.set('Cache-Control','no-store'); res.json({supportWhatsApp:n,pairingWebsiteUrl:config.PAIRING_WEBSITE_URL||'',binancePay:{enabled:BINANCE_PAY_ENABLED,comingSoon:BINANCE_PAY_COMING_SOON,configured:isBinancePayConfigured()},pricing:{kesPer10Coins:KES_PER_10_COINS,usdPer10Coins:USD_PER_10_COINS,usdMinimum:USD_MINIMUM,usdMinimumCoins:Math.ceil(USD_MINIMUM/USD_PER_10_COINS)*10}}); });
app.post('/api/register',asyncRoute(async(req,res)=>{
  const name=String(req.body.name||'').trim(); const email=String(req.body.email||'').trim().toLowerCase(); const password=String(req.body.password||'');
  if(name.length<2||name.length>80) return res.status(400).json({error:'Enter your name (2–80 characters).'});
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:'Enter a valid email address.'});
  if(password.length<8) return res.status(400).json({error:'Password must contain at least 8 characters.'});
  if(await User.exists({email})) return res.status(409).json({error:'An account with this email already exists.'});
  const passwordHash=await bcrypt.hash(password,12);
  const referralCode=String(req.body.referralCode||req.body.ref||'').trim().toUpperCase();
  const referrer=referralCode?await User.findOne({referralCode,role:'user'}).select('_id'):null;
  let user;
  try{ user=await User.create({name,email,passwordHash,emailVerified:false,role:'user',coins:0,referredBy:referrer?referrer._id:null,referralCode:makeReferralCode(),activationEmailOptIn:req.body.activationEmailOptIn===true}); }
  catch(e){ if(e?.code===11000) return res.status(409).json({error:'An account with this email already exists. Please try again.'}); throw e; }
  try{ await issueEmailOtp(user); }
  catch(e){ console.error('Registration verification email failed:',e.message); return res.status(503).json({error:'Your account was created, but the verification email could not be sent. Check the email sender configuration or contact support, then request a new code.',verificationRequired:true,email}); }
  res.status(201).json({ok:true,verificationRequired:true,email,message:'We sent a six-digit verification code to your email address.'});
}));
app.post('/api/verify-email',asyncRoute(async(req,res)=>{
  const email=String(req.body.email||'').trim().toLowerCase(); const code=String(req.body.code||'').trim();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!/^\d{6}$/.test(code)) return res.status(400).json({error:'Enter your email address and the six-digit code.'});
  const user=await User.findOne({email});
  if(!user) return res.status(400).json({error:'Verification could not be completed. Check your email and code.'});
  if(user.emailVerified){return res.status(200).json({ok:true,message:'Email is already verified. Please sign in.'});}
  if(!user.emailOtpHash||!user.emailOtpExpiresAt||user.emailOtpExpiresAt.getTime()<Date.now()) return res.status(400).json({error:'Your code has expired. Request a new verification code.'});
  if(Number(user.emailOtpAttempts||0)>=5) return res.status(429).json({error:'Too many incorrect attempts. Request a new verification code.'});
  user.emailOtpAttempts=Number(user.emailOtpAttempts||0)+1;
  const expected=hashEmailOtp(email,code); const a=Buffer.from(user.emailOtpHash,'hex'),b=Buffer.from(expected,'hex');
  const valid=a.length===b.length&&crypto.timingSafeEqual(a,b);
  if(!valid){await user.save();return res.status(400).json({error:'Incorrect verification code. Please try again.'});}
  user.emailVerified=true; user.emailOtpHash=null; user.emailOtpExpiresAt=null; user.emailOtpAttempts=0; await user.save();
  req.session.regenerate(err=>{if(err)return res.status(500).json({error:'Email verified, but sign-in could not start. Please log in.'});req.session.userId=String(user._id);req.session.save(se=>{if(se)return res.status(500).json({error:'Email verified, but your session could not be saved. Please log in.'});res.json({ok:true,user:{id:user._id,name:user.name,email:user.email,role:user.role,coins:user.coins,referralCode:user.referralCode}});});});
}));
app.post('/api/resend-verification',asyncRoute(async(req,res)=>{
  const email=String(req.body.email||'').trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:'Enter a valid email address.'});
  const user=await User.findOne({email});
  if(!user) return res.json({ok:true,message:'If the account needs verification, a new code will be sent.'});
  if(user.emailVerified) return res.json({ok:true,message:'This email is already verified. Please sign in.'});
  if(user.emailOtpLastSentAt&&Date.now()-user.emailOtpLastSentAt.getTime()<60*1000) return res.status(429).json({error:'Please wait one minute before requesting another code.'});
  await issueEmailOtp(user); res.json({ok:true,message:'A new verification code has been sent.'});
}));
app.post('/api/password/forgot',asyncRoute(async(req,res)=>{
  const email=String(req.body.email||'').trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:'Enter a valid email address.'});
  const user=await User.findOne({email});
  // Always return the same response so account existence is not disclosed.
  if(user){
    const token=crypto.randomBytes(32).toString('hex');
    user.passwordResetTokenHash=hashPasswordResetToken(token); user.passwordResetExpiresAt=new Date(Date.now()+30*60*1000); await user.save();
    const link=`${APP_BASE_URL}/?reset=${encodeURIComponent(token)}&email=${encodeURIComponent(user.email)}`;
    try{await sendPasswordResetEmail(user,link);}catch(e){user.passwordResetTokenHash=null;user.passwordResetExpiresAt=null;await user.save();console.error('Password reset email failed:',e.message);return res.status(503).json({error:'Could not send the reset email. Please try again later.'});}
  }
  res.json({ok:true,message:'If an account exists for that email, a password reset link has been sent.'});
}));
app.post('/api/password/reset',asyncRoute(async(req,res)=>{
  const email=String(req.body.email||'').trim().toLowerCase(), token=String(req.body.token||''), password=String(req.body.password||'');
  if(!email||!/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({error:'This reset link is invalid or expired. Request a new one.'});
  if(password.length<8) return res.status(400).json({error:'Password must contain at least 8 characters.'});
  const user=await User.findOne({email});
  if(!user||!user.passwordResetTokenHash||!user.passwordResetExpiresAt||user.passwordResetExpiresAt.getTime()<Date.now()) return res.status(400).json({error:'This reset link is invalid or expired. Request a new one.'});
  const expected=hashPasswordResetToken(token),a=Buffer.from(user.passwordResetTokenHash,'hex'),b=Buffer.from(expected,'hex');
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b)) return res.status(400).json({error:'This reset link is invalid or expired. Request a new one.'});
  user.passwordHash=await bcrypt.hash(password,12); user.passwordResetTokenHash=null; user.passwordResetExpiresAt=null; await user.save();
  if(req.session?.userId) await new Promise(resolve=>req.session.destroy(()=>resolve()));
  res.json({ok:true,message:'Password updated. You can now sign in with your new password.'});
}));
app.post('/api/login',asyncRoute(async(req,res)=>{
  const email=String(req.body.email||'').trim().toLowerCase(); const password=String(req.body.password||'');
  const user=await User.findOne({email}); if(!user||!(await bcrypt.compare(password,user.passwordHash))) return res.status(401).json({error:'Incorrect email or password.'});
  if(user.emailVerified===false) return res.status(403).json({error:'Please verify your email first. Use the verification code sent to your inbox.',verificationRequired:true,email:user.email});
  req.session.regenerate(err=>{ if(err) return res.status(500).json({error:'Could not create your session.'}); req.session.userId=String(user._id); req.session.save(se=>{ if(se) return res.status(500).json({error:'Could not save your session.'}); res.json({ok:true,user:{id:user._id,name:user.name,email:user.email,role:user.role,coins:user.coins}}); }); });
}));
app.post('/api/logout',(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get('/api/me',asyncRoute(async(req,res)=>{ if(!req.session?.userId) return res.json({authenticated:false}); const u=await User.findById(req.session.userId).select('-passwordHash -emailOtpHash'); if(!u) return res.json({authenticated:false}); res.set('Cache-Control','no-store'); res.json({authenticated:true,user:{id:u._id,name:u.name,email:u.email,role:u.role,coins:u.coins}}); }));
app.get('/api/catalogue',requireAuth,asyncRoute(async(req,res)=>{ const u=await User.findById(req.user._id).select('trialClaimedAt trialEndsAt coins'); const now=new Date(); const trialAvailable=!u.trialClaimedAt; const trialActive=!!(u.trialEndsAt&&u.trialEndsAt>now); const trialEligible=trialAvailable&&!trialActive&&Number(u.coins||0)===0; const approved=await BotSuggestion.find({status:'approved'}).sort({reviewedAt:1}); const bots=[...Object.entries(config.BOT_REPOSITORIES||{}).map(([id,bot])=>({id,name:bot.name,description:bot.description,repository:bot.repoUrl,branch:bot.branch||'main',pairingUrl:bot.pairingUrl||'',profileUrl:bot.profileUrl||'',sessionEnvKey:bot.sessionEnvKey||'SESSION_ID'})),...approved.map(b=>({id:b.approvedBotId,name:b.name,description:b.description||`Community bot · ${b.repoUrl}`,repository:b.repoUrl,branch:b.branch||'main',pairingUrl:b.pairingUrl,profileUrl:b.profileUrl||'',sessionEnvKey:b.sessionEnvKey||'SESSION_ID',community:true}))]; res.set('Cache-Control','no-store'); res.json({deploymentCost:DEPLOY_COST,balance:Number(u.coins||0),trial:{available:trialAvailable,active:trialActive,eligible:trialEligible,endsAt:u.trialEndsAt||null},plans:[{id:'monthly',months:1,coins:10},{id:'premium',months:2,coins:20}],bots}); }));
app.post('/api/bot-suggestions',requireAuth,asyncRoute(async(req,res)=>{const repoUrl=String(req.body.repoUrl||'').trim();const pairingUrl=String(req.body.pairingUrl||'').trim();const validHttps=u=>{try{return new URL(u).protocol==='https:';}catch{return false;}};if(!validHttps(repoUrl))return res.status(400).json({error:'Enter a valid HTTPS GitHub repository URL.'});let repo;try{repo=parseGithubRepo(repoUrl);}catch(e){return res.status(400).json({error:e.message});}if(!validHttps(pairingUrl))return res.status(400).json({error:'Enter a valid HTTPS pairing website URL.'});const name=repo.repo.replace(/[-_.]+/g,' ').trim().replace(/\b\w/g,c=>c.toUpperCase()).slice(0,60)||repo.repo;const branch='main';const sessionEnvKey='SESSION_ID';const pending=await BotSuggestion.findOne({userId:req.user._id,status:'pending',repoUrl:repo.url});if(pending)return res.status(409).json({error:'You already have a pending suggestion for this repository.'});const item=await BotSuggestion.create({userId:req.user._id,name,repoUrl:repo.url,pairingUrl,profileUrl:`https://github.com/${repo.owner}`,description:'',branch,sessionEnvKey});if(TELEGRAM_BOT_TOKEN&&TELEGRAM_ADMIN_CHAT_ID){const escHtml=v=>String(v||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');const msg=`🤖 <b>New Bot Suggestion</b>\n\n<b>${escHtml(name)}</b>\nBy: ${escHtml(req.user.name)} (${escHtml(req.user.email)})\nGitHub repository: ${escHtml(repo.url)}\nPairing website: ${escHtml(pairingUrl)}\n\nReview it in the Teddy Tech Admin Panel.`;await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID,msg).catch(e=>console.error('Bot suggestion Telegram alert failed:',e.message));}res.status(201).json({ok:true,message:'GitHub repository and pairing website sent to the admin for approval.',id:item._id});}));
app.get('/api/admin/bot-suggestions',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{const rows=await BotSuggestion.find().populate('userId','name email').sort({createdAt:-1}).limit(200);res.json(rows);}));
app.patch('/api/admin/bot-suggestions/:id',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{const status=String(req.body.status||'');if(!['approved','rejected'].includes(status))return res.status(400).json({error:'Choose approve or reject.'});const item=await BotSuggestion.findById(req.params.id);if(!item)return res.status(404).json({error:'Suggestion not found.'});if(item.status!=='pending')return res.status(409).json({error:'This suggestion has already been reviewed.'});if(status==='approved'){await getManifest(item.repoUrl,item.branch||'main');const slug=(item.name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,35)||'community-bot')+'-'+String(item._id).slice(-5);item.approvedBotId=slug;}item.status=status;item.adminNote=String(req.body.note||'').trim().slice(0,500);item.reviewedAt=new Date();await item.save();res.json({ok:true,status:item.status,botId:item.approvedBotId});}));
app.get('/api/manifest',requireAuth,asyncRoute(async(req,res)=>{ const repoUrl=String(req.query.repoUrl||'').trim(); const branch=String(req.query.branch||'main').trim(); if(!repoUrl) return res.status(400).json({error:'Enter a GitHub repository URL first.'}); const d=await getManifest(repoUrl,branch); res.json({repository:d.info.url,branch:d.info.branch,manifest:d.manifest}); }));
app.get('/api/app-name/suggest',requireAuth,asyncRoute(async(req,res)=>{ const prefix=normalizeAppPrefix(req.query.prefix); for(let a=0;a<12;a++){ const suffix=crypto.randomBytes(3).toString('hex'); const name=`${prefix}-${suffix}`.slice(0,30).replace(/-+$/,''); if(!validateHerokuAppName(name)) continue; if(await Deployment.exists({appName:name,status:{$ne:'deleted'}})) continue; if(await herokuAppNameAvailable(name)) return res.json({available:true,name,prefix:`${prefix}-`,scope:'connected-account'}); } return res.status(503).json({error:'Could not find an available Heroku name right now. Try another prefix.'}); }));
app.get('/api/app-name/check',requireAuth,asyncRoute(async(req,res)=>{ const name=normalizeHerokuAppName(req.query.name); if(!validateHerokuAppName(name)) return res.status(400).json({available:false,error:'Use 3–30 lowercase letters, numbers and hyphens; start with a letter and end with a letter or number.'}); if(await Deployment.exists({appName:name,status:{$ne:'deleted'}})) return res.json({available:false,name,message:'This name is already registered in TEDDY TECH BOT DEPLOYER.'}); const available=await herokuAppNameAvailable(name); return res.json({available,name,message:available?'This name is not present in the connected Heroku account. Heroku will make the final global availability check when deployment starts.':'This name is already taken in the connected Heroku account.'}); }));
async function canAccessDeployment(req,appName){ const q={appName:String(appName).toLowerCase(),status:{$ne:'deleted'}}; if(req.user.role!=='admin') q.userId=req.user._id; const d=await Deployment.findOne(q); if(req.user.role!=='admin'&&!d){ const e=new Error('This application does not belong to your account.'); e.status=403; throw e; } return d; }
app.post('/api/deploy',requireAuth,asyncRoute(async(req,res)=>{
  const name=normalizeHerokuAppName(req.body.name);
  const botId=String(req.body.botId||'').trim();
  const approvedSuggestion=await BotSuggestion.findOne({approvedBotId:botId,status:'approved'});
  const botConfig=(config.BOT_REPOSITORIES||{})[botId] || (approvedSuggestion?{name:approvedSuggestion.name,repoUrl:approvedSuggestion.repoUrl,branch:approvedSuggestion.branch||'main',pairingUrl:approvedSuggestion.pairingUrl,profileUrl:approvedSuggestion.profileUrl,sessionEnvKey:approvedSuggestion.sessionEnvKey||'SESSION_ID'}:null);
  if(!botConfig) return res.status(400).json({error:'Select a supported bot from the catalogue.'});
  const botName=botConfig.name; const repoUrl=botConfig.repoUrl; const branch=String(botConfig.branch||'main').trim();
  const supplied=req.body.env||{};
  if(!validateHerokuAppName(name)) return res.status(400).json({error:'Heroku app name must be 3–30 characters, start with a letter and end with a letter or number.'});
  if(!supplied||typeof supplied!=='object'||Array.isArray(supplied)) return res.status(400).json({error:'Invalid environment configuration.'});
  const {info,manifest}=await getManifest(repoUrl,branch);
  const sessionKey=String(botConfig.sessionEnvKey||'SESSION_ID');
  const sessionId=String(supplied.SESSION_ID||supplied[sessionKey]||'').trim();
  if(!sessionId) return res.status(400).json({error:'WhatsApp session ID is required. Use the selected bot’s pairing link to generate one.'});
  // Start with app.json defaults, then apply user-entered supported values.
  // The session key is translated per repository (SESSION_ID or SESSION).
  const overrides={};
  for(const [key,spec] of Object.entries(manifest.env||{})){
    if(['HEROKU_API_KEY','HEROKU_APP_NAME'].includes(key)) continue;
    const val=String(supplied[key] ?? spec.value ?? '').trim();
    if(key===sessionKey){ overrides[key]=sessionId; continue; }
    if(val) overrides[key]=val;
    else if(spec.required) return res.status(400).json({error:`${key} is required by this bot's app.json.`});
  }
  if(!Object.prototype.hasOwnProperty.call(overrides,sessionKey)) overrides[sessionKey]=sessionId;
  const existing=await Deployment.findOne({appName:name});
  if(existing&&existing.status!=='deleted') return res.status(409).json({error:'That Heroku app name is already registered in the deployer.'});
  if(await herokuAppNameAvailable(name)===false) return res.status(409).json({error:`The Heroku app name "${name}" is already taken. Choose another name or use Suggest available name.`});
  const requestedMonths=Number(req.body.planMonths||1);
  if(![1,2].includes(requestedMonths)) return res.status(400).json({error:'Choose the 1-month or 2-month hosting plan.'});
  let deployment, plan='monthly', coinsCharged=10, expiresAt;
  const ms=await mongoose.startSession();
  try{ await ms.withTransaction(async()=>{
    const now=new Date();
    let user=await User.findById(req.user._id).session(ms);
    if(!user) throw Object.assign(new Error('Account not found.'),{status:404});
    const trialActive=!!(user.trialEndsAt&&user.trialEndsAt>now);
    const trialAvailable=!user.trialClaimedAt;
    if(trialActive){ plan='trial'; coinsCharged=0; expiresAt=user.trialEndsAt; }
    else if(trialAvailable&&Number(user.coins||0)===0){
      user.trialClaimedAt=now; user.trialEndsAt=new Date(now.getTime()+24*60*60*1000); await user.save({session:ms});
      plan='trial'; coinsCharged=0; expiresAt=user.trialEndsAt;
    }else{
      plan=requestedMonths===2?'premium':'monthly'; coinsCharged=requestedMonths===2?20:10;
      const updated=await User.findOneAndUpdate({_id:req.user._id,coins:{$gte:coinsCharged}},{$inc:{coins:-coinsCharged}},{new:true,session:ms});
      if(!updated) throw Object.assign(new Error(`You need ${coinsCharged} coins for the ${requestedMonths}-month ${plan} plan. Please top up your wallet.`),{status:402});
      user=updated; expiresAt=new Date(now.getTime()+requestedMonths*30*24*60*60*1000);
      await WalletTransaction.create([{userId:req.user._id,type:'hosting_charge',delta:-coinsCharged,balanceAfter:user.coins,reference:name,description:`${requestedMonths}-month ${plan} hosting for ${botName} (${name})`}],{session:ms});
    }
    if(existing){ existing.userId=req.user._id; existing.botName=botName; existing.repoUrl=info.url; existing.repoOwner=info.owner; existing.repoName=info.repo; existing.branch=info.branch; existing.setupId=null; existing.buildId=null; existing.status='queued'; existing.statusMessage='Waiting for Heroku'; existing.coinsCharged=coinsCharged; existing.chargedAt=now; existing.refunded=false; existing.plan=plan; existing.expiresAt=expiresAt; existing.deletedAt=null; existing.updatedAt=now; await existing.save({session:ms}); deployment=existing; }
    else{ const docs=await Deployment.create([{userId:req.user._id,appName:name,botName,repoUrl:info.url,repoOwner:info.owner,repoName:info.repo,branch:info.branch,status:'queued',statusMessage:'Waiting for Heroku',coinsCharged,plan,expiresAt}],{session:ms}); deployment=docs[0]; }
  }); }finally{ await ms.endSession(); }
  try{
    const setup=await heroku('/app-setups',{method:'POST',body:JSON.stringify({app:{name},source_blob:{url:info.tarball},overrides:{env:overrides}})});
    deployment.setupId=setup.id; deployment.status='building'; deployment.statusMessage='Heroku is preparing the build.'; deployment.updatedAt=new Date(); await deployment.save();
    res.json({ok:true,setup,coinsCharged,plan,expiresAt,balance:(await User.findById(req.user._id)).coins});
  }catch(e){ await refundDeployment(deployment,e.message); throw e; }
}));
app.get('/api/setups/:id',requireAuth,asyncRoute(async(req,res)=>{
  const deployment=await Deployment.findOne({setupId:req.params.id}); if(!deployment) return res.status(404).json({error:'Deployment setup not found.'});
  if(req.user.role!=='admin'&&String(deployment.userId)!==String(req.user._id)) return res.status(403).json({error:'You cannot view this deployment.'});
  const setup=await heroku(`/app-setups/${encodeURIComponent(req.params.id)}`); let buildResult=null;
  if(setup.app?.name&&setup.build?.id&&setup.build.status==='succeeded'){ try{ buildResult=await heroku(`/apps/${encodeURIComponent(setup.app.name)}/builds/${encodeURIComponent(setup.build.id)}/result`); }catch{} }
  const ss=String(setup.status||'pending').toLowerCase(); const bs=String(setup.build?.status||'').toLowerCase();
  if(['failed','failure','canceled','cancelled','errored'].includes(ss)||['failed','failure','canceled','cancelled','errored'].includes(bs)) await refundDeployment(deployment,setup.failure_message||setup.build?.status||'Heroku build failed');
  else{ deployment.status=['succeeded','success','complete','completed'].includes(ss)?'deploying':'building'; deployment.statusMessage=`Setup: ${ss}; build: ${bs||'waiting'}`; deployment.buildId=setup.build?.id||deployment.buildId; deployment.updatedAt=new Date(); await deployment.save(); }
  res.json({setup,buildResult,deployment:{appName:deployment.appName,status:deployment.status,refunded:deployment.refunded}});
}));
app.get('/api/setups/:id/build-logs',requireAuth,asyncRoute(async(req,res)=>{
  const deployment=await Deployment.findOne({setupId:req.params.id}); if(!deployment) return res.status(404).type('text/plain').send('Deployment not found.');
  if(req.user.role!=='admin'&&String(deployment.userId)!==String(req.user._id)) return res.status(403).type('text/plain').send('Access denied.');
  const setup=await heroku(`/app-setups/${encodeURIComponent(req.params.id)}`); const streamUrl=setup.build?.output_stream_url;
  if(!streamUrl) return res.status(202).type('text/plain').send('Waiting for Heroku to start the build and publish its logs…\n');
  const parsed=new URL(streamUrl); if(parsed.protocol!=='https:'||parsed.hostname!=='build-output.heroku.com') return res.status(502).type('text/plain').send('Heroku returned an unexpected build log address.');
  const controller=new AbortController(); res.on('close',()=>controller.abort());
  const upstream=await fetch(parsed.toString(),{headers:{Accept:'text/plain'},signal:controller.signal}); if(!upstream.ok) throw Object.assign(new Error(`Heroku build log stream returned ${upstream.status}.`),{status:502});
  res.status(200); res.setHeader('Content-Type','text/plain; charset=utf-8'); res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff');
  if(!upstream.body) return res.end(); const reader=upstream.body.getReader();
  while(true){ const {done,value}=await reader.read(); if(done||res.destroyed) break; if(!res.write(Buffer.from(value))) await new Promise(r=>res.once('drain',r)); } if(!res.destroyed) res.end();
}));
async function herokuAppSummary(appData,deployment){
  try{
    const [dynos,formation]=await Promise.all([heroku(`/apps/${encodeURIComponent(appData.name)}/dynos`),heroku(`/apps/${encodeURIComponent(appData.name)}/formation`)]);
    const webDynos=dynos.filter(d=>d.type==='web'); const running=webDynos.filter(d=>d.state==='up').length; const starting=webDynos.some(d=>['starting','restarting'].includes(d.state)); const crashed=webDynos.some(d=>d.state==='crashed');
    const webFormation=formation.find(f=>f.type==='web'); const desired=webFormation?Number(webFormation.quantity||0):0;
    let status=appData.maintenance?'maintenance':running>0?'running':starting?'starting':crashed?'offline':desired===0?'scaled-down':'offline';
    if(deployment&&running===0&&!crashed&&!appData.maintenance&&['queued','building','deploying'].includes(deployment.status)) status=deployment.status==='queued'?'building':deployment.status;
    if(deployment?.status==='failed') status='failed';
    if(running>0&&deployment){ let changed=false; if(deployment.status!=='running'){ deployment.status='running'; deployment.statusMessage='Web dyno is running.'; deployment.updatedAt=new Date(); changed=true; } if(!deployment.firstRunningAt){deployment.firstRunningAt=new Date();changed=true;} if(changed) await deployment.save(); try{await awardReferralForFirstSuccessfulDeployment(deployment);}catch(e){console.error('Referral reward processing failed:',e.message);} }
    else if(crashed&&deployment&&deployment.status!=='failed'&&deployment.status!=='offline'){ deployment.status='offline'; deployment.statusMessage='The web dyno crashed after deployment.'; deployment.updatedAt=new Date(); await deployment.save(); }
    return {id:appData.id,name:appData.name,web_url:appData.web_url,created_at:appData.created_at,updated_at:appData.updated_at,region:appData.region?.name||null,stack:appData.stack?.name||null,maintenance:appData.maintenance,status,status_reason:deployment?.status==='failed'?(deployment.statusMessage||(deployment.refunded?'Deployment failed; coins refunded.':'Deployment failed during the free trial.')):crashed?'The web dyno crashed.':null,running_dynos:running,total_web_dynos:webDynos.length,desired_web_dynos:desired,owner_email:deployment?.ownerEmail||undefined,bot_name:deployment?.botName||undefined,repo_url:deployment?.repoUrl||undefined,setup_id:deployment?.setupId||undefined,build_id:deployment?.buildId||undefined,deployment_status:deployment?.status||undefined,refunded:deployment?.refunded||false,plan:deployment?.plan||undefined,expires_at:deployment?.expiresAt||undefined,remaining_ms:deployment?.expiresAt?Math.max(0,new Date(deployment.expiresAt).getTime()-Date.now()):undefined};
  }catch(e){ return {id:appData.id,name:appData.name,web_url:appData.web_url,status:'unknown',error:e.message,owner_email:deployment?.ownerEmail||undefined}; }
}
app.get('/api/apps',requireAuth,asyncRoute(async(req,res)=>{
  let appRecords=[]; let deployments;
  if(req.user.role==='admin'){ const all=await heroku('/apps'); deployments=await Deployment.find({status:{$ne:'deleted'}}).populate('userId','email name'); const map=new Map(deployments.map(d=>[d.appName,d])); appRecords=all.map(a=>({app:a,deployment:map.get(a.name)||null})); }
  else{ deployments=await Deployment.find({userId:req.user._id,status:{$ne:'deleted'}}).populate('userId','email name').sort({createdAt:-1}); for(const d of deployments){ try{ const ad=await heroku(`/apps/${encodeURIComponent(d.appName)}`); appRecords.push({app:ad,deployment:d}); }catch(e){ if(e.status===404) appRecords.push({app:{id:d.appName,name:d.appName,web_url:null},deployment:d,missing:true}); else throw e; } } }
  const results=await Promise.all(appRecords.map(async({app:appData,deployment,missing})=>{
    if(deployment){ deployment.ownerEmail=deployment.userId?.email;
      if(deployment.setupId&&['queued','building','deploying'].includes(deployment.status)){ try{ const s=await heroku(`/app-setups/${encodeURIComponent(deployment.setupId)}`); const ss=String(s.status||'').toLowerCase(); const bb=String(s.build?.status||'').toLowerCase(); if(['failed','failure','canceled','cancelled','errored'].includes(ss)||['failed','failure','canceled','cancelled','errored'].includes(bb)) await refundDeployment(deployment,s.failure_message||'Heroku build failed'); else if(['succeeded','success','complete','completed'].includes(ss)){ deployment.status='deploying'; deployment.buildId=s.build?.id||deployment.buildId; await deployment.save(); } }catch(e){ console.warn('Setup refresh failed:',e.message); } }
      else if(deployment.buildId&&deployment.status==='building'){ try{ const b=await heroku(`/apps/${encodeURIComponent(deployment.appName)}/builds/${encodeURIComponent(deployment.buildId)}`); const bs=String(b.status||'').toLowerCase(); if(['failed','failure','canceled','cancelled','errored'].includes(bs)) await refundDeployment(deployment,b.error_message||'Heroku build failed'); else if(['succeeded','success'].includes(bs)){ deployment.status='deploying'; deployment.statusMessage='Build completed; waiting for the web dyno.'; deployment.updatedAt=new Date(); await deployment.save(); } }catch(e){ console.warn('Build refresh failed:',e.message); } }
    }
    if(missing) return {id:appData.id,name:appData.name,web_url:null,status:deployment?.status==='failed'?'failed':'offline',status_reason:deployment?.statusMessage||'This app was not found in Heroku.',bot_name:deployment?.botName,setup_id:deployment?.setupId,build_id:deployment?.buildId,plan:deployment?.plan,expires_at:deployment?.expiresAt,remaining_ms:deployment?.expiresAt?Math.max(0,new Date(deployment.expiresAt).getTime()-Date.now()):undefined};
    return herokuAppSummary(appData,deployment);
  }));
  res.set('Cache-Control','no-store'); res.json(results);
}));
app.get('/api/deployments',requireAuth,asyncRoute(async(req,res)=>{ const q=req.user.role==='admin'?{}:{userId:req.user._id}; const list=await Deployment.find(q).populate('userId','name email').sort({createdAt:-1}).limit(200); res.json(list.map(d=>({id:d._id,user:d.userId?{name:d.userId.name,email:d.userId.email}:null,appName:d.appName,botName:d.botName,repoUrl:d.repoUrl,branch:d.branch,setupId:d.setupId,buildId:d.buildId,status:d.status,statusMessage:d.statusMessage,coinsCharged:d.coinsCharged,refunded:d.refunded,plan:d.plan,expiresAt:d.expiresAt,createdAt:d.createdAt}))); }));
app.get('/api/apps/:name',requireAuth,asyncRoute(async(req,res)=>{ await canAccessDeployment(req,req.params.name); const name=encodeURIComponent(req.params.name); const [details,formation,configVars]=await Promise.all([heroku(`/apps/${name}`),heroku(`/apps/${name}/formation`),heroku(`/apps/${name}/config-vars`)]); for(const k of ['HEROKU_API_KEY','PAYSTACK_SECRET_KEY','MONGODB_URI','SESSION_SECRET']) delete configVars[k]; res.set('Cache-Control','no-store'); res.json({details,formation,configVars}); }));
app.post('/api/apps/:name/restart',requireAuth,asyncRoute(async(req,res)=>{ const n=req.params.name; await canAccessDeployment(req,n); if((config.PROTECTED_APP_NAMES||[]).includes(n)) return res.status(403).json({error:'This app is protected.'}); await heroku(`/apps/${encodeURIComponent(n)}/dynos`,{method:'DELETE'}); res.json({ok:true,message:'Restart requested.'}); }));
app.post('/api/apps/:name/renew',requireAuth,asyncRoute(async(req,res)=>{ const n=String(req.params.name).toLowerCase(); const d=await canAccessDeployment(req,n); if(!d) return res.status(404).json({error:'Deployment not found.'}); if(d.expiresAt&&d.expiresAt<=new Date()) return res.status(410).json({error:'This hosting period has expired. Deploy the bot again using a paid hosting plan.'}); const months=Number(req.body.months||1); if(![1,2].includes(months)) return res.status(400).json({error:'Choose 1 or 2 months.'}); const coins=months===2?20:10; const session=await mongoose.startSession(); let newExpiry; let balance; try{await session.withTransaction(async()=>{const u=await User.findOneAndUpdate({_id:req.user._id,coins:{$gte:coins}},{$inc:{coins:-coins}},{new:true,session});if(!u)throw Object.assign(new Error(`You need ${coins} coins to renew this bot.`),{status:402});const current=await Deployment.findOne({_id:d._id,status:{$ne:'deleted'}}).session(session);if(!current)throw Object.assign(new Error('This bot is no longer active.'),{status:404});const base=current.expiresAt&&current.expiresAt>new Date()?current.expiresAt:new Date();newExpiry=new Date(base.getTime()+months*30*24*60*60*1000);current.expiresAt=newExpiry;current.plan=months===2?'premium':'monthly';current.statusMessage=`Hosting renewed for ${months} month(s).`;current.updatedAt=new Date();await current.save({session});await WalletTransaction.create([{userId:req.user._id,type:'hosting_renewal',delta:-coins,balanceAfter:u.coins,reference:n,description:`${months}-month hosting renewal for ${n}`}],{session});balance=u.coins;});}finally{await session.endSession();}res.json({ok:true,expiresAt:newExpiry,balance,message:`Hosting renewed until ${newExpiry.toLocaleString()}.`}); }));
app.put('/api/apps/:name/config-vars',requireAuth,asyncRoute(async(req,res)=>{
  const nameRaw=req.params.name; await canAccessDeployment(req,nameRaw); if((config.PROTECTED_APP_NAMES||[]).includes(nameRaw)) return res.status(403).json({error:'This app is protected.'});
  const vars=req.body&&req.body.vars; if(!vars||typeof vars!=='object'||Array.isArray(vars)) return res.status(400).json({error:'Send vars as a JSON object of KEY: VALUE pairs. Use null to remove a key.'});
  const patch={}; const prot=new Set(['HEROKU_API_KEY','PAYSTACK_SECRET_KEY','MONGODB_URI','SESSION_SECRET']);
  for(const [k,v] of Object.entries(vars)){ if(prot.has(k)) return res.status(403).json({error:`${k} is managed securely by Teddy Tech and cannot be viewed or edited here.`}); if(!/^[A-Z][A-Z0-9_]{0,99}$/.test(k)) return res.status(400).json({error:`Invalid environment variable name: ${k}`}); if(v!==null&&typeof v!=='string'&&typeof v!=='number'&&typeof v!=='boolean') return res.status(400).json({error:`Value for ${k} must be text, a number, boolean, or null.`}); patch[k]=v===null?null:String(v); }
  if(!Object.keys(patch).length) return res.status(400).json({error:'Enter at least one environment variable to update.'});
  const updated=await heroku(`/apps/${encodeURIComponent(nameRaw)}/config-vars`,{method:'PATCH',body:JSON.stringify(patch)}); res.set('Cache-Control','no-store'); res.json({ok:true,configVars:updated,message:'Environment variables updated successfully.'});
}));
app.delete('/api/apps/:name',requireAuth,asyncRoute(async(req,res)=>{ const n=req.params.name; const d=await canAccessDeployment(req,n); if((config.PROTECTED_APP_NAMES||[]).includes(n)) return res.status(403).json({error:'This app is protected.'}); if(String(req.body.confirm||'')!==n) return res.status(400).json({error:'Confirmation does not match app name.'}); await heroku(`/apps/${encodeURIComponent(n)}`,{method:'DELETE'}); if(d){ d.status='deleted'; d.deletedAt=new Date(); d.updatedAt=new Date(); await d.save(); } res.json({ok:true}); }));
app.get('/api/apps/:name/build-logs/:buildId',requireAuth,asyncRoute(async(req,res)=>{
  await canAccessDeployment(req,req.params.name); const build=await heroku(`/apps/${encodeURIComponent(req.params.name)}/builds/${encodeURIComponent(req.params.buildId)}`); const streamUrl=build.output_stream_url;
  if(!streamUrl) return res.status(202).type('text/plain').send('Waiting for Heroku to publish this build log stream…\n'); const parsed=new URL(streamUrl); if(parsed.protocol!=='https:'||parsed.hostname!=='build-output.heroku.com') return res.status(502).type('text/plain').send('Heroku returned an unexpected build log address.');
  const c=new AbortController(); res.on('close',()=>c.abort()); const up=await fetch(parsed.toString(),{headers:{Accept:'text/plain'},signal:c.signal}); if(!up.ok) throw Object.assign(new Error(`Heroku build log stream returned ${up.status}.`),{status:502});
  res.status(200); res.setHeader('Content-Type','text/plain; charset=utf-8'); res.setHeader('Cache-Control','no-store'); if(!up.body) return res.end(); const reader=up.body.getReader(); while(true){ const {done,value}=await reader.read(); if(done||res.destroyed) break; if(!res.write(Buffer.from(value))) await new Promise(r=>res.once('drain',r)); } if(!res.destroyed) res.end();
}));
app.get('/api/apps/:name/logs',requireAuth,asyncRoute(async(req,res)=>{ await canAccessDeployment(req,req.params.name); const name=encodeURIComponent(req.params.name); const ls=await heroku(`/apps/${name}/log-sessions`,{method:'POST',body:JSON.stringify({lines:200,source:'app',dyno:null,tail:false})}); if(!ls.logplex_url) return res.status(502).json({error:'Heroku did not return a log URL.'}); const r=await fetch(ls.logplex_url,{headers:{Accept:'text/plain'}}); if(!r.ok) throw Object.assign(new Error(`Log retrieval failed: ${r.status}`),{status:502}); res.type('text/plain').send(await r.text()); }));
app.post('/api/payments/initialize',requireAuth,asyncRoute(async(req,res)=>{
  const coins=Number(req.body.coins); const currency=String(req.body.currency||'KES').toUpperCase();
  const country=String(req.body.country||'Kenya').trim().slice(0,60);
  if(!Number.isInteger(coins)||coins<10||coins%10!==0||coins>100000) return res.status(400).json({error:'Choose a coin amount in multiples of 10 (minimum 10 coins).'});
  if(!['KES','USD'].includes(currency)) return res.status(400).json({error:'Choose KES or USD.'});
  if(!country) return res.status(400).json({error:'Select your country.'});
  if(currency==='KES' && country.toLowerCase()!=='kenya') return res.status(400).json({error:'KES checkout is for Kenya. Choose USD card checkout for international customers.'});
  const packs=coins/10; let amountMinor; if(currency==='KES') amountMinor=Math.round(packs*KES_PER_10_COINS*100); else{ amountMinor=Math.round(packs*USD_PER_10_COINS*100); if(amountMinor<Math.round(USD_MINIMUM*100)) return res.status(400).json({error:`Paystack USD checkout minimum is $${USD_MINIMUM.toFixed(2)}. Choose at least ${Math.ceil(USD_MINIMUM/USD_PER_10_COINS)*10} coins for USD, or pay in KES to buy 10 coins.`}); }
  const reference=`Teddy${Date.now()}${crypto.randomBytes(5).toString('hex')}`; const payment=await Payment.create({userId:req.user._id,reference,coins,amountMinor,currency,country,provider:'paystack',status:'pending'}); const cb=`${getPublicBase(req)}/api/payments/callback`;
  try{ const data=await paystackRequest('/transaction/initialize',{method:'POST',body:JSON.stringify({email:req.user.email,amount:amountMinor,currency,reference,callback_url:cb,channels:currency==='USD'?['card']:['card','mobile_money'],metadata:{user_id:String(req.user._id),coins,currency,country}})}); payment.authorizationUrl=data.authorization_url; await payment.save(); res.json({ok:true,authorizationUrl:data.authorization_url,reference,coins,amountMinor,currency}); }catch(e){ payment.status='initialization_failed'; await payment.save(); throw e; }
}));
app.get('/api/payments/callback',asyncRoute(async(req,res)=>{ const ref=String(req.query.reference||req.query.trxref||''); if(!ref) return res.redirect('/?payment=missing'); try{ const p=await verifyPaystackReference(ref); return res.redirect(p.credited?'/?payment=success':'/?payment=pending'); }catch(e){ console.error('Paystack callback verification failed:',e.message); return res.redirect('/?payment=failed'); } }));
app.post('/api/payments/webhook',asyncRoute(async(req,res)=>{
  if(!config.PAYSTACK_SECRET_KEY) return res.sendStatus(503); const sig=String(req.headers['x-paystack-signature']||''); const raw=req.rawBody||Buffer.from(JSON.stringify(req.body||{})); const exp=crypto.createHmac('sha512',config.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
  const a=Buffer.from(sig); const b=Buffer.from(exp); if(a.length!==b.length||!crypto.timingSafeEqual(a,b)) return res.sendStatus(401);
  let ev; try{ ev=req.body; if(!ev||typeof ev!=='object') ev=JSON.parse(raw.toString('utf8')); }catch{ return res.sendStatus(400); }
  if(ev.event==='charge.success'&&ev.data?.reference){ try{ await verifyPaystackReference(ev.data.reference); }catch(e){ console.warn('Paystack webhook fulfillment deferred:',e.message); } }
  res.sendStatus(200);
}));


// ================= M-PESA MANUAL PAYMENT =================
app.post('/api/mpesa-manual/initialize', requireAuth, asyncRoute(async(req,res)=>{
  const coins = Number(req.body.coins);
  const country = String(req.body.country || '').trim().slice(0,60);
  if(!Number.isInteger(coins) || coins < 10 || coins % 10 !== 0 || coins > 100000)
    return res.status(400).json({error:'Choose coins in multiples of 10 (minimum 10).'});
  if(!country) return res.status(400).json({error:'Select your country.'});
  const amountMinor = Math.round((coins / 10) * KES_PER_10_COINS * 100);
  const reference = `THP-MP-${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  await Payment.create({userId:req.user._id,reference,coins,amountMinor,currency:'KES',provider:'mpesa-manual',status:'pending_receipt',country});
  res.json({ok:true,reference,coins,amountKes:(amountMinor/100).toFixed(2),currency:'KES',country,phone:MPESA_RECEIVER_PHONE,accountName:MPESA_RECEIVER_NAME,status:'pending_receipt'});
}));
app.get('/api/mpesa-manual/order/:reference', requireAuth, asyncRoute(async(req,res)=>{
  const p = await Payment.findOne({reference:req.params.reference,userId:req.user._id,provider:'mpesa-manual'});
  if(!p) return res.status(404).json({error:'Payment not found.'});
  const user = await User.findById(req.user._id).select('coins');
  res.json({ok:true,reference:p.reference,coins:p.coins,amountKes:(p.amountMinor/100).toFixed(2),status:p.status,credited:p.credited,adminNote:p.adminNote||'',currentBalance:user?.coins||0});
}));
app.post('/api/mpesa-manual/upload-receipt', requireAuth, asyncRoute(async(req,res)=>{
  const {reference,receiptImage,customerPaymentRef} = req.body;
  if(!reference || !receiptImage || !String(receiptImage).startsWith('data:image/')) return res.status(400).json({error:'Payment screenshot is required.'});
  if(receiptImage.length > 8*1024*1024) return res.status(413).json({error:'Screenshot is too large. Please upload an image under 6 MB.'});
  const p = await Payment.findOne({reference,userId:req.user._id,provider:'mpesa-manual'});
  if(!p) return res.status(404).json({error:'Payment not found.'});
  if(p.credited) return res.status(400).json({error:'This payment was already credited.'});
  if(p.status === 'awaiting_verification') return res.status(400).json({error:'Receipt already sent. Pending approval.'});
  if(!TELEGRAM_BOT_TOKEN || !TELEGRAM_ADMIN_CHAT_ID) return res.status(503).json({error:'Telegram notifications are not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_CHAT_ID.'});
  p.receiptImage=receiptImage; p.customerPaymentRef=String(customerPaymentRef||'').trim().slice(0,100); p.receiptUploadedAt=new Date(); p.status='awaiting_verification'; p.adminNote='';
  await p.save();
  try{
    const user=await User.findById(req.user._id).select('name email');
    await sendMpesaReceiptToTelegram(p,user);
  }catch(e){p.status='pending_receipt';await p.save();return res.status(502).json({error:`Screenshot saved but Telegram notification failed: ${e.message}`});}
  res.json({ok:true,message:'M-Pesa screenshot sent. Pending manual verification.',status:p.status});
}));

// ================= BINANCE PAY MANUAL =================
app.post('/api/binance-pay/initialize', requireAuth, asyncRoute(async(req,res)=>{
  const coins = Number(req.body.coins);
  if(!Number.isInteger(coins) || coins < 10 || coins % 10 !== 0 || coins > 100000)
    return res.status(400).json({error:'Choose coins in multiples of 10 (minimum 10).'});
  if(!isBinancePayConfigured())
    return res.status(503).json({error:'Binance Pay is not configured yet. Set BINANCE_PAY_UID and BINANCE_PAY_EMAIL.'});
  const packs = coins / 10;
  const amountMinor = Math.round(packs * USD_PER_10_COINS * 100);
  const usdAmount = (amountMinor/100).toFixed(2);
  const reference = `THP-BN-${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  await Payment.create({ userId:req.user._id, reference, coins, amountMinor, currency:'BINANCE_USD', provider:'binance-pay', status:'pending_receipt', binanceUid:BINANCE_PAY_UID, binanceEmail:BINANCE_PAY_EMAIL });
  res.json({ok:true, reference, coins, amountMinor, usdAmount, currency:'USDT', binanceUid:BINANCE_PAY_UID, binanceEmail:BINANCE_PAY_EMAIL, status:'pending_receipt'});
}));
app.get('/api/binance-pay/order/:reference', requireAuth, asyncRoute(async(req,res)=>{
  const p = await Payment.findOne({reference:req.params.reference, userId:req.user._id});
  if(!p) return res.status(404).json({error:'Payment not found.'});
  const user = await User.findById(req.user._id).select('coins');
  res.json({ok:true, reference:p.reference, coins:p.coins, usdAmount:(p.amountMinor/100).toFixed(2), binanceUid:p.binanceUid || BINANCE_PAY_UID, binanceEmail:p.binanceEmail || BINANCE_PAY_EMAIL, status:p.status, credited:p.credited, adminNote:p.adminNote || '', currentBalance:user?.coins || 0});
}));
app.post('/api/binance-pay/upload-receipt', requireAuth, asyncRoute(async(req,res)=>{
  const {reference, receiptImage} = req.body;
  if(!reference || !receiptImage) return res.status(400).json({error:'Reference and receipt screenshot are required.'});
  const p = await Payment.findOne({reference, userId:req.user._id});
  if(!p) return res.status(404).json({error:'Payment not found.'});
  if(p.credited) return res.status(400).json({error:'This payment was already credited.'});
  if(p.status === 'awaiting_verification') return res.status(400).json({error:'Receipt already sent. Pending - Waiting for Approval.'});
  if(!TELEGRAM_BOT_TOKEN || !TELEGRAM_ADMIN_CHAT_ID) return res.status(503).json({error:'Telegram notifications are not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_CHAT_ID in Heroku Config Vars.'});
  p.receiptImage = receiptImage; p.receiptUploadedAt = new Date(); p.status = 'awaiting_verification'; p.adminNote = '';
  await p.save();
  try{
    const user = await User.findById(req.user._id).select('name email');
    await sendBinanceReceiptToTelegram(p, user);
  }catch(e){
    p.status='pending_receipt'; await p.save();
    return res.status(502).json({error:`Receipt saved but Telegram could not be notified: ${e.message}. Check the Telegram bot token, admin chat ID and bot permissions, then try again.`});
  }
  res.json({ok:true, message:'Receipt sent to Telegram. Pending - Waiting for Approval.', status:p.status});
}));
async function notifySupportTicket(ticket,user){
  if(!TELEGRAM_BOT_TOKEN||!TELEGRAM_ADMIN_CHAT_ID)return;
  const escHtml=v=>String(v||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const msg=ticket.messages[ticket.messages.length-1];
  await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID,`🎫 <b>Support ticket ${escHtml(ticket.ticketNumber)}</b>\nSubject: ${escHtml(ticket.subject)}\nUser: ${escHtml(user.name)} (${escHtml(user.email)})\n\n${escHtml(msg?.body)}\n\nReply to this message in Telegram, or send:\n<code>/reply ${escHtml(ticket.ticketNumber)} Your message</code>`);
}
app.post('/api/telegram/webhook', asyncRoute(async(req,res)=>{
  const allowedAdminChatId = String(TELEGRAM_ADMIN_CHAT_ID||'');
  const incoming=req.body?.message;
  if(incoming?.text){
    if(!allowedAdminChatId||String(incoming.chat?.id)!==allowedAdminChatId)return res.sendStatus(200);
    const raw=String(incoming.text).trim(); let ticketNumber='',replyText='';
    const cmd=raw.match(/^\/reply\s+(TKT-\d{8}(?:-[A-Z0-9]+)?)\s+([\s\S]+)$/i);
    if(cmd){ticketNumber=cmd[1].toUpperCase();replyText=cmd[2].trim();}
    else if(incoming.reply_to_message?.text){const m=String(incoming.reply_to_message.text).match(/support ticket (TKT-\d{8}(?:-[A-Z0-9]+)?)/i);if(m){ticketNumber=m[1].toUpperCase();replyText=raw;}}
    if(ticketNumber&&replyText){const t=await SupportTicket.findOne({ticketNumber});if(t&&t.status!=='closed'){t.messages.push({sender:'admin',body:replyText.slice(0,4000)});t.status='waiting_user';t.updatedAt=new Date();await t.save();await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID,`✅ Reply delivered to ${ticketNumber}.`);}}
    return res.sendStatus(200);
  }
  const cb = req.body?.callback_query;
  if(!cb || !cb.data) return res.sendStatus(200);
  const callbackAdminChatId = String(TELEGRAM_ADMIN_CHAT_ID||'');
  if(!callbackAdminChatId || String(cb.message?.chat?.id) !== callbackAdminChatId){
    await telegramApi('answerCallbackQuery',{callback_query_id:cb.id,text:'You are not authorized to approve payments.'}).catch(()=>{});
    return res.sendStatus(200);
  }
  const [action, reference] = String(cb.data).split(':');
  if(!['bn_approve','bn_reject','mp_approve','mp_reject'].includes(action) || !reference) return res.sendStatus(200);
  // Acknowledge immediately so Telegram does not leave the button spinning.
  await telegramApi('answerCallbackQuery',{callback_query_id:cb.id,text:action.endsWith('_approve')?'Processing approval…':'Processing rejection…'}).catch(()=>{});
  res.sendStatus(200);
  try{
    const payment = await Payment.findOne({reference});
    if(!payment || !(['bn_approve','bn_reject'].includes(action) ? payment.provider==='binance-pay' : payment.provider==='mpesa-manual')) return;
    if(action === 'bn_approve' || action === 'mp_approve'){
      if(payment.credited) return;
      await creditPaymentByReference(reference, payment.provider==='mpesa-manual' ? 'M-Pesa (Manual)' : 'Binance Pay (Telegram Manual)');
      const u = await User.findById(payment.userId).select('coins');
      await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID, `✅ Approved <code>${reference}</code> - ${payment.coins} coins added. New balance: ${u?.coins}`);
      await telegramApi('editMessageReplyMarkup',{chat_id:cb.message.chat.id,message_id:cb.message.message_id,reply_markup:{inline_keyboard:[[{text:'✅ APPROVED',callback_data:'done'}]]}}).catch(()=>{});
    } else {
      if(payment.credited) return;
      payment.status = 'rejected'; payment.adminNote = 'Receipt not valid. Send correct payment and upload again.'; await payment.save();
      await sendTelegramMessage(TELEGRAM_ADMIN_CHAT_ID, `❌ Rejected <code>${reference}</code>`);
      await telegramApi('editMessageReplyMarkup',{chat_id:cb.message.chat.id,message_id:cb.message.message_id,reply_markup:{inline_keyboard:[[{text:'❌ REJECTED',callback_data:'done'}]]}}).catch(()=>{});
    }
  }catch(e){ console.error('Telegram webhook processing error:', e.message); }
}));
app.post('/api/binance-pay/webhook', asyncRoute(async(req,res)=>{ return res.json({ok:true, message:'Binance Pay is manual. Use Telegram approve.'}); }));
app.get('/api/binance-pay/callback', asyncRoute(async(req,res)=>{ return res.redirect('/?payment=pending&provider=binance-pay'); }));
// Admin backup approve - also never expires
app.post('/api/admin/binance-pay/:reference/approve', requireAuth, requireAdmin, asyncRoute(async(req,res)=>{
  const p = await Payment.findOne({reference:req.params.reference});
  if(!p) return res.status(404).json({error:'Payment not found.'});
  if(p.credited) return res.status(400).json({error:'Already credited.'});
  await creditPaymentByReference(p.reference, 'Binance Pay (Manual)');
  res.json({ok:true, message:`Approved. ${p.coins} coins added.`});
}));
app.post('/api/admin/binance-pay/:reference/reject', requireAuth, requireAdmin, asyncRoute(async(req,res)=>{
  const p = await Payment.findOne({reference:req.params.reference});
  if(!p) return res.status(404).json({error:'Payment not found.'});
  if(p.credited) return res.status(400).json({error:'Already credited.'});
  p.status='rejected'; p.adminNote=String(req.body.note||'Receipt not valid.'); await p.save();
  res.json({ok:true, message:'Rejected.'});
}));

app.get('/api/email-preferences',requireAuth,asyncRoute(async(req,res)=>{const u=await User.findById(req.user._id).select('activationEmailOptIn activationEmailOptOut');res.json({enabled:!!u?.activationEmailOptIn&&!u?.activationEmailOptOut});}));
app.post('/api/email-preferences',requireAuth,asyncRoute(async(req,res)=>{if(typeof req.body.enabled!=='boolean')return res.status(400).json({error:'enabled must be true or false.'});const update=req.body.enabled?{$set:{activationEmailOptIn:true,activationEmailOptOut:false,activationEmailStage:0}}:{$set:{activationEmailOptIn:false,activationEmailOptOut:true}};await User.updateOne({_id:req.user._id},update);res.json({ok:true,enabled:req.body.enabled});}));
app.get('/api/referrals/me',requireAuth,asyncRoute(async(req,res)=>{
  const user=await User.findById(req.user._id); const code=await assignReferralCode(user);
  const [total,rewarded,rewards]=await Promise.all([User.countDocuments({referredBy:user._id}),User.countDocuments({referredBy:user._id,referralRewardedAt:{$ne:null}}),WalletTransaction.aggregate([{$match:{userId:user._id,type:'referral_reward'}},{$group:{_id:null,total:{$sum:'$delta'}}}])]);
  res.set('Cache-Control','no-store'); res.json({code,link:`${APP_BASE_URL}/?ref=${encodeURIComponent(code)}`,rewardCoins:REFERRAL_REWARD_COINS,total,rewarded,coinsEarned:rewards[0]?.total||0});
}));
app.get('/email/unsubscribe',asyncRoute(async(req,res)=>{
  const id=verifyEmailOptOutToken(req.query.token); if(!id) return res.status(400).type('text').send('This unsubscribe link is invalid.');
  await User.updateOne({_id:id},{$set:{activationEmailOptOut:true}});
  res.status(200).type('html').send('<main style="font-family:Arial,sans-serif;max-width:560px;margin:60px auto;padding:24px"><h2>TEDDY TECH email preferences updated</h2><p>You will no longer receive account activation reminder emails. Essential account and payment messages may still be sent.</p><a href="/">Return to TEDDY TECH</a></main>');
}));
app.get('/api/wallet',requireAuth,asyncRoute(async(req,res)=>{ const [user,transactions,payments]=await Promise.all([User.findById(req.user._id).select('coins'),WalletTransaction.find({userId:req.user._id}).sort({createdAt:-1}).limit(50),Payment.find({userId:req.user._id}).sort({createdAt:-1}).limit(20).select('-authorizationUrl')]); res.json({coins:user.coins,transactions,payments,pricing:{kesPer10Coins:KES_PER_10_COINS,usdPer10Coins:USD_PER_10_COINS,usdMinimum:USD_MINIMUM,usdMinimumCoins:Math.ceil(USD_MINIMUM/USD_PER_10_COINS)*10},binancePay:{enabled:BINANCE_PAY_ENABLED,comingSoon:BINANCE_PAY_COMING_SOON,configured:isBinancePayConfigured(),usdPer10Coins:USD_PER_10_COINS}}); }));

// Shared promo codes: every distinct email can redeem once; the same email cannot redeem twice.
app.post('/api/promo-codes/claim',requireAuth,asyncRoute(async(req,res)=>{
  const code=String(req.body.code||'').trim().toUpperCase();
  if(!/^[A-Z0-9][A-Z0-9-]{3,31}$/.test(code)) return res.status(400).json({error:'Enter a valid promo code (4–32 letters, numbers or hyphens).'});
  const email=String(req.user.email||'').trim().toLowerCase();
  if(!email) return res.status(400).json({error:'Your account must have a valid email address to claim a promo code.'});
  const session=await mongoose.startSession(); let result;
  try{
    await session.withTransaction(async()=>{
      const promo=await PromoCode.findOne({code,status:{$ne:'revoked'}}).session(session);
      if(!promo) {
        const existing=await PromoCode.findOne({code}).session(session);
        throw Object.assign(new Error(!existing?'Promo code not found.':'This promo code has been revoked.'),{status:400});
      }
      // Backward compatibility: block the original claimant of a code redeemed under
      // the old globally-single-use implementation, while allowing other emails to use it.
      if(promo.claimedBy && String(promo.claimedBy)===String(req.user._id)) {
        throw Object.assign(new Error('This email has already claimed this promo code.'),{status:409});
      }
      const prior=await PromoRedemption.findOne({promoCodeId:promo._id,email}).session(session);
      if(prior) throw Object.assign(new Error('This email has already claimed this promo code.'),{status:409});
      const user=await User.findByIdAndUpdate(req.user._id,{$inc:{coins:promo.coins}},{new:true,session});
      if(!user) throw Object.assign(new Error('Your wallet account could not be found.'),{status:404});
      await PromoRedemption.create([{promoCodeId:promo._id,userId:user._id,email,coins:promo.coins}],{session});
      await WalletTransaction.create([{userId:user._id,type:'promo_code',delta:promo.coins,balanceAfter:user.coins,reference:promo.code,description:`Claimed promo code ${promo.code} (+${promo.coins} coins)`}],{session});
      result={coins:promo.coins,balance:user.coins,code:promo.code};
    });
  } catch(e) {
    if(e?.code===11000) return res.status(409).json({error:'This email has already claimed this promo code.'});
    if(e?.status) return res.status(e.status).json({error:e.message});
    throw e;
  } finally { await session.endSession(); }
  res.json({ok:true,...result,message:`Success! ${result.coins} Teddy Coins have been added to your wallet.`});
}));
app.post('/api/admin/promo-codes',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
  const code=String(req.body.code||'').trim().toUpperCase(); const coins=Number(req.body.coins);
  if(!/^[A-Z0-9][A-Z0-9-]{3,31}$/.test(code)) return res.status(400).json({error:'Code must be 4–32 characters using letters, numbers or hyphens.'});
  if(!Number.isSafeInteger(coins)||coins<1||coins>1000000) return res.status(400).json({error:'Coins must be a whole number from 1 to 1,000,000.'});
  try{ const promo=await PromoCode.create({code,coins,createdBy:req.user._id}); res.status(201).json({ok:true,promo}); }
  catch(e){ if(e?.code===11000) return res.status(409).json({error:'That promo code already exists.'}); throw e; }
}));
app.get('/api/admin/promo-codes',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
  const rows=await PromoCode.find().sort({createdAt:-1}).limit(300).lean();
  const ids=rows.map(p=>p._id);
  const counts=await PromoRedemption.aggregate([{$match:{promoCodeId:{$in:ids}}},{$group:{_id:'$promoCodeId',count:{$sum:1}}}]);
  const countMap=new Map(counts.map(x=>[String(x._id),x.count]));
  res.json(rows.map(p=>({ _id:p._id,code:p.code,coins:p.coins,status:p.status==='revoked'?'revoked':'active',claimCount:(countMap.get(String(p._id))||0)+(p.claimedBy?1:0),createdAt:p.createdAt,claimedAt:p.claimedAt,claimedBy:null,revokedAt:p.revokedAt })));
}));
app.post('/api/admin/promo-codes/:id/revoke',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
  const promo=await PromoCode.findOneAndUpdate({_id:req.params.id,status:{$ne:'revoked'}},{$set:{status:'revoked',revokedAt:new Date()}},{new:true});
  if(!promo){const existing=await PromoCode.findById(req.params.id);if(!existing)return res.status(404).json({error:'Promo code not found.'});return res.status(409).json({error:'This promo code is already revoked.'});}
  res.json({ok:true,promo:{id:promo._id,code:promo.code,status:promo.status}});
}));

// Dedicated, role-scoped support APIs. Customer queries are always pinned to req.user._id.
app.get('/api/admin/support/conversations',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 res.set('Cache-Control','no-store, no-cache, must-revalidate, private');
 const q={}; const status=String(req.query.status||'').trim();
 if(status==='open')q.status='open';else if(status==='pending')q.status={$in:['waiting_user','pending']};else if(status==='resolved')q.status={$in:['closed','resolved']};
 const rows=await SupportTicket.find(q).sort({updatedAt:-1}).limit(500).populate('userId','name email');
 res.json(rows.map(t=>{const o=t.toObject();o.unreadCount=(t.messages||[]).filter(m=>m.sender==='user'&&!m.readByAdmin).length;o.status=o.status==='closed'?'resolved':o.status==='waiting_user'?'pending':o.status;return o;}));
}));
app.get('/api/admin/support/conversations/:id',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 res.set('Cache-Control','no-store, no-cache, must-revalidate, private');
 const t=await SupportTicket.findById(req.params.id).populate('userId','name email');if(!t)return res.status(404).json({error:'Conversation not found.'});
 t.messages.forEach(m=>{if(m.sender==='user')m.readByAdmin=true;});await t.save();res.json(t);
}));
app.post('/api/admin/support/conversations/:id/reply',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 const body=String(req.body.message||'').trim(),clientMessageId=String(req.body.clientMessageId||'').trim(),replyToMessageId=String(req.body.replyToMessageId||'').trim();if(!body||body.length>4000)return res.status(400).json({error:'Reply must contain 1–4000 characters.'});
 if(!/^[A-Za-z0-9_-]{8,100}$/.test(clientMessageId))return res.status(400).json({error:'A valid message submission ID is required.'});
 const t=await SupportTicket.findById(req.params.id);if(!t)return res.status(404).json({error:'Conversation not found.'});
 if(t.messages.some(m=>m.clientMessageId===clientMessageId))return res.json({ok:true,duplicate:true,ticket:t});
 if(replyToMessageId&&!t.messages.id(replyToMessageId))return res.status(400).json({error:'The message you selected no longer exists.'});t.messages.push({sender:'admin',body,clientMessageId,replyToMessageId:replyToMessageId||undefined,readByCustomer:false});t.status='waiting_user';t.updatedAt=new Date();await t.save();res.status(201).json({ok:true,ticket:t});
}));
app.patch('/api/admin/support/conversations/:id/status',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 const status=String(req.body.status||'');const map={open:'open',pending:'waiting_user',resolved:'closed'};if(!map[status])return res.status(400).json({error:'Status must be open, pending, or resolved.'});
 const t=await SupportTicket.findByIdAndUpdate(req.params.id,{status:map[status],updatedAt:new Date()},{new:true});if(!t)return res.status(404).json({error:'Conversation not found.'});res.json({ok:true,ticket:t});
}));
app.get('/api/support/conversations',requireAuth,asyncRoute(async(req,res)=>{
 res.set('Cache-Control','no-store, no-cache, must-revalidate, private');
 const rows=await SupportTicket.find({userId:req.user._id}).sort({updatedAt:-1}).limit(100);
 // The customer chat displays the latest active conversation (or the latest
 // closed one when no active ticket exists). Only mark messages in that
 // conversation as read; opening chat must not silently read other tickets.
 const visibleConversation=rows.find(t=>t.status!=='closed')||rows[0];
 if(visibleConversation){let changed=false;visibleConversation.messages.forEach(m=>{if(m.sender==='admin'&&!m.readByCustomer){m.readByCustomer=true;changed=true;}});if(changed)await visibleConversation.save();}
 res.json(rows);
}));
app.get('/api/support/tickets',requireAuth,asyncRoute(async(req,res)=>{const q=req.user.role==='admin'?{}:{userId:req.user._id};const rows=await SupportTicket.find(q).sort({updatedAt:-1}).limit(100).populate('userId','name email');res.json(rows);}));
app.post('/api/support/tickets',requireAuth,asyncRoute(async(req,res)=>{
 const subject=String(req.body.subject||'Support request').trim().slice(0,120),body=String(req.body.message||'').trim().slice(0,4000);
 if(!body)return res.status(400).json({error:'Write a message before submitting.'});
 const ticketNumber='TKT-'+String(Date.now()).slice(-8);
 const welcome='Hello, this is TEDDY-XMD assistant. How can I help you?';
 const ticket=await SupportTicket.create({ticketNumber,userId:req.user._id,subject,messages:[{sender:'system',body:welcome},{sender:'user',body}]});
 try{await notifySupportTicket(ticket,req.user);}catch(e){console.error('Support Telegram notification failed:',e.message);}
 res.status(201).json({ok:true,ticket});
}));
app.post('/api/support/tickets/:id/replies',requireAuth,asyncRoute(async(req,res)=>{
 const body=String(req.body.message||'').trim().slice(0,4000);if(!body)return res.status(400).json({error:'Reply cannot be empty.'});
 const ticket=await SupportTicket.findById(req.params.id);if(!ticket)return res.status(404).json({error:'Ticket not found.'});
 if(req.user.role!=='admin'&&String(ticket.userId)!==String(req.user._id))return res.status(403).json({error:'You cannot access this ticket.'});
 if(ticket.status==='closed'&&req.user.role!=='admin')return res.status(400).json({error:'This ticket is closed.'});
 ticket.messages.push({sender:req.user.role==='admin'?'admin':'user',body});ticket.status=req.user.role==='admin'?'waiting_user':'open';ticket.updatedAt=new Date();await ticket.save();if(req.user.role!=='admin'){try{await notifySupportTicket(ticket,req.user);}catch(e){console.error('Support Telegram notification failed:',e.message);}}res.json({ok:true,ticket});
}));
app.patch('/api/support/tickets/:id/status',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{let status=String(req.body.status||'');if(status==='pending')status='waiting_user';if(status==='resolved')status='closed';if(!['open','waiting_user','closed'].includes(status))return res.status(400).json({error:'Invalid ticket status.'});const ticket=await SupportTicket.findByIdAndUpdate(req.params.id,{status,updatedAt:new Date()},{new:true});if(!ticket)return res.status(404).json({error:'Ticket not found.'});res.json({ok:true,ticket});}));

// Continuous support chat: reuse the customer's latest non-resolved conversation.
app.post('/api/support/chat/message',requireAuth,asyncRoute(async(req,res)=>{
 const body=String(req.body.message||'').trim(),clientMessageId=String(req.body.clientMessageId||'').trim();
 if(!body||body.length>4000)return res.status(400).json({error:'Message must contain 1–4000 characters.'});
 if(!/^[A-Za-z0-9_-]{8,100}$/.test(clientMessageId))return res.status(400).json({error:'A valid message submission ID is required.'});
 let ticket=await SupportTicket.findOne({userId:req.user._id,status:{$ne:'closed'}}).sort({updatedAt:-1});
 if(!ticket){
  ticket=await SupportTicket.create({ticketNumber:'TKT-'+String(Date.now()).slice(-8)+'-'+crypto.randomBytes(2).toString('hex').toUpperCase(),userId:req.user._id,subject:'Website support chat',messages:[{sender:'system',body:'Hello, this is TEDDY-XMD assistant. How can I help you?'}]});
 }
 if(ticket.messages.some(m=>m.clientMessageId===clientMessageId))return res.json({ok:true,duplicate:true,ticket});
 ticket.messages.push({sender:'user',body,clientMessageId});ticket.status='open';ticket.updatedAt=new Date();await ticket.save();
 try{await notifySupportTicket(ticket,req.user);}catch(e){console.error('Support Telegram notification failed:',e.message);}
 res.status(201).json({ok:true,ticket});
}));
app.post('/api/admin/support/broadcast',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 const message=String(req.body.message||'').trim(),broadcastId=String(req.body.broadcastId||'').trim();
 if(!message||message.length>4000)return res.status(400).json({error:'Message must contain 1–4000 characters.'});
 if(!/^[A-Za-z0-9_-]{8,100}$/.test(broadcastId))return res.status(400).json({error:'A valid broadcast ID is required.'});
 if(await SupportTicket.exists({'messages.broadcastId':broadcastId}))return res.status(409).json({error:'This broadcast was already sent.'});
 const users=await User.find({role:'user'}).select('_id');let sent=0,failed=[];
 for(const user of users){try{
  let t=await SupportTicket.findOne({userId:user._id,status:{$ne:'closed'}}).sort({updatedAt:-1});
  if(!t)t=await SupportTicket.create({ticketNumber:'TKT-'+Date.now().toString().slice(-8)+'-'+crypto.randomBytes(3).toString('hex').toUpperCase(),userId:user._id,subject:'TEDDY-XMD announcement',messages:[]});
  t.messages.push({sender:'admin',body:message,broadcastId,readByCustomer:false});t.status='waiting_user';t.updatedAt=new Date();await t.save();sent++;
 }catch(e){failed.push({userId:String(user._id),error:e.message});}}
 res.json({ok:failed.length===0,sent,failed,broadcastId,total:users.length});
}));
app.get('/api/admin/summary',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 const [users,deployments,payments,coins,payingRows,successfulDeployments,referred,rewarded,rev] = await Promise.all([
  User.countDocuments({role:'user'}),Deployment.countDocuments({status:{$ne:'deleted'}}),Payment.countDocuments({status:'success',credited:true}),User.aggregate([{$group:{_id:null,total:{$sum:'$coins'}}}]),
  Payment.distinct('userId',{status:'success',credited:true}),Deployment.countDocuments({firstRunningAt:{$ne:null},refunded:false}),User.countDocuments({role:'user',referredBy:{$ne:null}}),User.countDocuments({role:'user',referralRewardedAt:{$ne:null}}),
  Payment.aggregate([{$match:{status:'success',credited:true}},{$group:{_id:'$currency',amountMinor:{$sum:'$amountMinor'},count:{$sum:1}}}])
 ]);
 const paidUsers=payingRows.length; res.json({users,deployments,successfulPayments:payments,coinsInWallets:coins[0]?.total||0,paidUsers,successfulDeployments,conversionRate:users?Number((paidUsers/users*100).toFixed(1)):0,referredUsers:referred,rewardedReferrals:rewarded,revenueByCurrency:rev});
}));
app.get('/api/admin/users',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{ const users=await User.find({role:'user'}).select('-passwordHash -emailOtpHash').sort({createdAt:-1}).limit(500); res.json(users); }));
app.post('/api/admin/users/:id/coins',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
  const delta=Number(req.body.delta); const reason=String(req.body.reason||'Admin wallet adjustment').trim().slice(0,200);
  if(!Number.isInteger(delta)||delta===0||Math.abs(delta)>1000000) return res.status(400).json({error:'Enter a non-zero whole number of coins.'});
  const ms=await mongoose.startSession(); let updated;
  try{ await ms.withTransaction(async()=>{ const q={_id:req.params.id}; if(delta<0) q.coins={$gte:Math.abs(delta)}; updated=await User.findOneAndUpdate(q,{$inc:{coins:delta}},{new:true,session:ms}).select('-passwordHash'); if(!updated) throw Object.assign(new Error(delta<0?'User does not exist or has insufficient coins.':'User not found.'),{status:404}); await WalletTransaction.create([{userId:updated._id,type:'admin_adjustment',delta,balanceAfter:updated.coins,description:reason}],{session:ms}); }); }finally{ await ms.endSession(); }
  res.json({ok:true,user:updated});
}));
app.get('/api/admin/payments',requireAuth,requireAdmin,asyncRoute(async(req,res)=>{ const rows=await Payment.find().populate('userId','name email').sort({createdAt:-1}).limit(300); res.json(rows.map(p=>({reference:p.reference,user:p.userId?{name:p.userId.name,email:p.userId.email}:null,coins:p.coins,amountMinor:p.amountMinor,currency:p.currency,provider:p.provider||'paystack',status:p.status,credited:p.credited,createdAt:p.createdAt,paidAt:p.paidAt}))); }));
app.get('/downloads/TEDDY-XMD.apk',(req,res)=>{ const apkPath=path.join(__dirname,'public','downloads','TEDDY-XMD.apk'); if(!fs.existsSync(apkPath)) return res.status(404).type('text/plain').send('TEDDY-XMD Android APK is not available yet.'); res.setHeader('Content-Type','application/vnd.android.package-archive'); res.setHeader('Content-Disposition','attachment; filename="TEDDY-XMD.apk"'); return res.sendFile(apkPath); });
app.use(express.static(path.join(__dirname,'public')));
app.get('/{*splat}',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
async function registerTelegramWebhook(){
  if(!TELEGRAM_BOT_TOKEN || !config.PUBLIC_URL) return;
  const webhookUrl = `${String(config.PUBLIC_URL).replace(/\/$/,'')}/api/telegram/webhook`;
  const body = {url:webhookUrl,allowed_updates:['message','callback_query']};
  try{
    await telegramApi('setWebhook',body);
    console.log('Telegram webhook registered:',webhookUrl);
  }catch(e){ console.error('Telegram webhook registration failed:',e.message); }
}
async function start(){
  if(!config.MONGODB_URI||String(config.MONGODB_URI).includes('PASTE_YOUR_')){ console.error('Set MONGODB_URI in Heroku Settings > Config Vars.'); process.exit(1); }
  if(!config.SESSION_SECRET||String(config.SESSION_SECRET).length<32||String(config.SESSION_SECRET).startsWith('REPLACE_WITH_')){ console.error('Set SESSION_SECRET in Heroku Config Vars to a unique random value of at least 32 characters.'); process.exit(1); }
  if(!config.ADMIN?.EMAIL||String(config.ADMIN.EMAIL).startsWith('YOUR_')||!config.ADMIN?.PASSWORD||String(config.ADMIN.PASSWORD).startsWith('CHANGE_THIS')||String(config.ADMIN.PASSWORD).length<8){ console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD in Heroku Config Vars (password at least 8 characters).'); process.exit(1); }
  await mongoose.connect(config.MONGODB_URI); console.log('Connected to MongoDB Atlas.'); console.log(`Binance Pay: MANUAL + LIVE | Configured: ${isBinancePayConfigured()} | UID: ${BINANCE_PAY_UID ? 'set' : 'MISSING'} | Email: ${BINANCE_PAY_EMAIL ? 'set' : 'MISSING'} | Telegram: ${TELEGRAM_BOT_TOKEN ? 'set' : 'MISSING'} | Approval: NEVER EXPIRES`);
  try{ const idx=await User.collection.indexes(); for(const name of ['username_1','number_1']){ if(idx.some(i=>i.name===name)){ await User.collection.dropIndex(name); console.log(`Removed obsolete MongoDB users.${name} index.`); } } }catch(e){ if(![26,27].includes(e.code)&&!/not found|ns does not exist/i.test(e.message||'')) throw e; }
  // Backfill referral codes for existing accounts without changing their balances or credentials.
  await User.updateMany({activationEmailStage:{$exists:false}},{$set:{activationEmailStage:0,activationEmailOptIn:false,activationEmailOptOut:false}});
  await User.updateMany({emailVerified:{$exists:false}},{$set:{emailVerified:true}});
  const legacyHosting=await Deployment.find({status:{$ne:'deleted'},expiresAt:null}).limit(10000);
  for(const d of legacyHosting){const origin=d.chargedAt||d.createdAt||new Date();d.plan='monthly';d.expiresAt=new Date(new Date(origin).getTime()+30*24*60*60*1000);await d.save();}
  console.log(`Applied 30-day hosting expiry to ${legacyHosting.length} legacy deployments.`);
  const usersWithoutCodes=await User.find({referralCode:{$exists:false}}).limit(5000);
  for(const u of usersWithoutCodes){try{await assignReferralCode(u);}catch(e){console.warn('Could not backfill referral code:',u._id,e.message);}}
  const adminEmail=String(config.ADMIN.EMAIL||'').trim().toLowerCase(); const adminPassword=String(config.ADMIN.PASSWORD||''); if(!adminEmail||adminPassword.length<8) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 8 characters).');
  let admin=await User.findOne({email:adminEmail}); if(!admin){ admin=await User.create({name:'Teddy Tech Admin',email:adminEmail,passwordHash:await bcrypt.hash(adminPassword,12),emailVerified:true,role:'admin',coins:0}); console.log(`Created administrator account: ${adminEmail}`); } else if(admin.role!=='admin'){ admin.role='admin'; await admin.save(); }
  const server = app.listen(PORT,()=>{ console.log(`TEDDY TECH BOT DEPLOYER listening on ${PORT}`); processExpiredDeployments().catch(e=>console.error('Expiry sweep failed:',e.message)); setInterval(()=>processExpiredDeployments().catch(e=>console.error('Expiry sweep failed:',e.message)),60*1000).unref(); registerTelegramWebhook(); if(getMailTransport()){ console.log('SMTP email delivery enabled (verification + activation reminders).'); processActivationReminders().catch(e=>console.error('Activation reminder job failed:',e.message)); setInterval(()=>processActivationReminders().catch(e=>console.error('Activation reminder job failed:',e.message)),60*60*1000).unref(); } else { console.log('Email delivery disabled: configure SMTP_HOST, SMTP_USER and SMTP_PASS.'); } });
  // Heroku sends SIGTERM during dyno replacement/deployments; drain cleanly.
  const shutdown = signal => {
    console.log(`${signal} received; closing HTTP server...`);
    server.close(async () => {
      try { await mongoose.disconnect(); } catch (e) { console.error('MongoDB disconnect:', e.message); }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once('SIGTERM',()=>shutdown('SIGTERM'));
  process.once('SIGINT',()=>shutdown('SIGINT'));
}
app.use((error,req,res,next)=>{ if(res.headersSent) return next(error); sendError(res,error); });
start().catch(e=>{ console.error('Startup failed:',e.message); process.exit(1); });
