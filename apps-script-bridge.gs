/**
 * PSA-HKT Assignment Bridge — Apps Script Web App
 * ─────────────────────────────────────────────────────────────────────
 * Reads Staff + Flights from Google Sheets, writes Assignments back,
 * with Workspace SSO auth, LockService for concurrency, audit logging.
 *
 * DEPLOY:
 *   1. drive.google.com → New → More → Google Apps Script (standalone)
 *   2. Paste this whole file → save
 *   3. Set the IDs in CONFIG below
 *   4. Deploy → New deployment → Web app
 *        Execute as:      User accessing the web app   (NOT "Me"!)
 *        Who has access:  Anyone within aotga.com
 *   5. Copy URL → paste into PSA-HKT-LIVE.html Sync field (no token needed)
 *
 * AUTH MODEL:
 *   • User opens HTML → browser is signed in to Google Workspace
 *   • All fetch() to this script carry the user's identity automatically
 *   • Session.getActiveUser().getEmail() returns the real caller
 *   • Users tab (in Master) gates who can WRITE
 *   • Reads are open to anyone in the domain
 */

// ───────────────────────────────────────────────────────────────────────
// CONFIG — edit these IDs once after setup
// ───────────────────────────────────────────────────────────────────────
var CFG = {
  // Pax Manpower = Staff master (same file). Has tabs: Total, Users, BotConfig, Logs, Roster
  STAFF_FILE_ID:      '1oqKI1lbXDow6JCHCOqRIhT7o7dI9U9zfpyV8CJGOUJ8',
  MASTER_FILE_ID:     '1oqKI1lbXDow6JCHCOqRIhT7o7dI9U9zfpyV8CJGOUJ8',
  FLIGHT_FILE_ID:     '1Y3ft-vkHQ5Rm2LVmq1Zz_2j8n5T8wLgCJtdBKhqfBAA',
  ASSIGNMENT_FILE_ID: '1UDfFDWDihh71c_mNuZ96xAeGGZqKbL-ITFHx8eh7PMA',

  STAFF_TAB:        'Total',    // staff master tab inside Pax Manpower file
  FLIGHT_TAB:       '',         // empty = first tab of Flight file
  USERS_TAB:        'Users',
  LOGS_TAB:         'Logs',
  ROSTER_FILE_ID:   '',         // '' = auto-create a SEPARATE spreadsheet
                                //      (kept out of the crowded Pax Manpower
                                //      file); id remembered in ScriptProperties
  ROSTER_TAB:       'Roster',   // tab name inside the roster spreadsheet
  DATE_TAB_FORMAT:  'ddMMM',    // e.g. 13MAY  — matches BotConfig in Pax Manpower

  ASSIGNMENT_HEADERS: ['Date','Team','Flight','FI','Role','Slot','EmpID','EmpName','At','By'],

  // Roles eligible to assign (everyone else is read-only). Empty = open to whole Users tab.
  ALLOWED_WRITERS:  []          // e.g. ['hansa.sr@aotga.com', 'sup-team@aotga.com']
};

// ───────────────────────────────────────────────────────────────────────
// SLA DATABASE — 60+ airlines · ported from PSA-HKT-LIVE.html
//   ci = check-in OPEN min before STD (negative)
//   cc = check-in CLOSE min before STD (negative)
//   go = gate-monitor OPEN min before STD
//   brief = briefing min before ci-open
//   post  = post-flight min after STD
//   roles[i] = [label, count, jobCode, area]   area ∈ ALL/CI/GATE/ARR
// ───────────────────────────────────────────────────────────────────────
var SLA = {
  'QR':  {ci:-240,cc:-45,go:-75,brief:60,post:30,total:20,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',11,'CT/G','CI'],['ARRIVAL',3,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'MH':  {ci:-240,cc:-60,go:-75,brief:60,post:30,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',2,'GA','GATE']]},
  'DE':  {ci:-240,cc:-45,go:-75,brief:60,post:30,total:12,roles:[['SUPERVISOR',2,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'OM':  {ci:-240,cc:-45,go:-75,brief:60,post:30,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'EY':  {ci:-180,cc:-60,go:-60,brief:60,post:30,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',9,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',0,'GA','GATE']]},
  'AY':  {ci:-180,cc:-45,go:-60,brief:60,post:30,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'DV':  {ci:-180,cc:-40,go:-60,brief:10,post:30,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'SQ':  {ci:-240,cc:-40,go:-75,brief:60,post:30,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'CX':  {ci:-240,cc:-60,go:-60,brief:60,post:30,total:15,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',5,'GA','GATE']]},
  'LY':  {ci:-240,cc:-60,go:-75,brief:60,post:30,total:16,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',8,'CT/G','CI'],['ARRIVAL',3,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'SU':  {ci:-180,cc:-40,go:15, brief:60,post:30,total:23,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',16,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'W5':  {ci:-180,cc:-60,go:-120,brief:60,post:30,total:15,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',7,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'B2':  {ci:-180,cc:-40,go:15, brief:60,post:30,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'AK':  {ci:-180,cc:-60,go:-50,brief:15,post:30,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',3,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'QZ':  {ci:-180,cc:-60,go:-50,brief:15,post:30,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',3,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  '8M':  {ci:-180,cc:-60,go:-60,brief:15,post:30,total:8, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',3,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',2,'GA','GATE']]},
  'PG':  {ci:-180,cc:-40,go:-45,brief:30,post:20,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'KE':  {ci:-240,cc:-60,go:-75,brief:60,post:30,total:16,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',8,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'OZ':  {ci:-180,cc:-60,go:-60,brief:60,post:30,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',7,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'KC':  {ci:-180,cc:-60,go:-60,brief:60,post:30,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'NO':  {ci:-180,cc:-60,go:-60,brief:45,post:30,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'AF':  {ci:-180,cc:-60,go:-60,brief:45,post:30,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'LJ':  {ci:-180,cc:-60,go:-60,brief:45,post:30,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'OV':  {ci:-180,cc:-60,go:-60,brief:45,post:30,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'EK':  {ci:-240,cc:-60,go:-60,brief:60,post:30,total:17,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',4,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',5,'GA','GATE']]},
  'UO':  {ci:-180,cc:-60,go:-60,brief:30,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'BY':  {ci:-180,cc:-60,go:-60,brief:30,post:30,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'FY':  {ci:-160,cc:-60,go:-60,brief:30,post:30,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',3,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  '6B':  {ci:-180,cc:-60,go:-60,brief:30,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'WY':  {ci:-180,cc:-60,go:-45,brief:20,post:20,total:13,roles:[['SUPERVISOR',2,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'G9':  {ci:-180,cc:-75,go:-60,brief:20,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'DK':  {ci:-180,cc:-75,go:-60,brief:30,post:20,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',5,'GA','GATE']]},
  '9C':  {ci:-180,cc:-60,go:-60,brief:30,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'TK':  {ci:-180,cc:-60,go:-60,brief:60,post:30,total:18,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',8,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',6,'GA','GATE']]},
  'VJ':  {ci:-180,cc:-50,go:-60,brief:30,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'SG':  {ci:-180,cc:-60,go:-50,brief:30,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'HY':  {ci:-180,cc:-60,go:-100,brief:30,post:20,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'OD':  {ci:-180,cc:-60,go:-60,brief:30,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'TR':  {ci:-150,cc:-60,go:-45,brief:30,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  '6E':  {ci:-180,cc:-75,go:-60,brief:15,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'QP':  {ci:-195,cc:-60,go:-75,brief:30,post:20,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'SV':  {ci:-240,cc:-60,go:-60,brief:30,post:30,total:16,roles:[['SUPERVISOR',2,'SUP','ALL'],['CHECK-IN',7,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'WK':  {ci:-210,cc:-60,go:-60,brief:60,post:30,total:15,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',7,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'KA':  {ci:-180,cc:-60,go:-60,brief:30,post:30,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  '3U':  {ci:-180,cc:-60,go:-60,brief:15,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'CA':  {ci:-180,cc:-40,go:-60,brief:15,post:30,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'CZ':  {ci:-180,cc:-45,go:-70,brief:15,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'MU':  {ci:-180,cc:-60,go:-60,brief:10,post:30,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'FM':  {ci:-180,cc:-60,go:-60,brief:10,post:30,total:12,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'HO':  {ci:-180,cc:-60,go:-60,brief:15,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'HU':  {ci:-180,cc:-60,go:-60,brief:15,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'AQ':  {ci:-180,cc:-60,go:-60,brief:15,post:30,total:10,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'HX':  {ci:-240,cc:-60,go:-60,brief:15,post:30,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'AI':  {ci:-195,cc:-60,go:-70,brief:15,post:20,total:13,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',2,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'IX':  {ci:-180,cc:-60,go:-75,brief:15,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'JQ':  {ci:-180,cc:-60,go:-90,brief:45,post:20,total:17,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',7,'CT/G','CI'],['ARRIVAL',3,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',5,'GA','GATE']]},
  'IT':  {ci:-180,cc:-45,go:-60,brief:30,post:20,total:10,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',0,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',4,'GA','GATE']]},
  'N0':  {ci:-240,cc:-60,go:-135,brief:60,post:20,total:14,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',6,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',5,'GA','GATE']]},
  'PVT':     {ci:-60, cc:-20,go:-20,brief:20,post:20,total:3, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',1,'CT/G','CI'],['GATE AGENT',1,'GA','GATE']]},
  'CHARTER': {ci:-120,cc:-30,go:-30,brief:30,post:20,total:5, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',2,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE AGENT',1,'GA','GATE']]},
  'ZF':      {ci:-180,cc:-45,go:-45,brief:30,post:20,total:10,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',2,'GA','GATE']]},
  'HH':      {ci:-180,cc:-45,go:-45,brief:30,post:20,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',2,'GA','GATE']]},
  'LO':      {ci:-180,cc:-45,go:-45,brief:30,post:20,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',2,'GA','GATE']]},
  'EO':      {ci:-180,cc:-45,go:-45,brief:30,post:20,total:9, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',2,'GA','GATE']]},
  'S7':      {ci:-180,cc:-45,go:-45,brief:30,post:20,total:11,roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',5,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',3,'GA','GATE']]},
  'DEFAULT': {ci:-180,cc:-45,go:-45,brief:60,post:20,total:8, roles:[['SUPERVISOR',1,'SUP','ALL'],['CHECK-IN',4,'CT/G','CI'],['ARRIVAL',1,'ARR','ARR'],['GATE MONITOR',1,'GM','GATE'],['GATE AGENT',1,'GA','GATE']]}
};
function getSLAraw(airline){ return SLA[airline] || SLA['DEFAULT']; }
// CT/G covers GATE: when an SLA defines a CT/G role the check-in CT/G
// staffing also works the gate, so GA/GATE slots are absorbed. Effective
// roles/total drop GA/GATE so autoAssignDay never demands separate gate
// agents and the count matches the client. Timing uses getSLAraw.
function slaEffective(sla){
  if (!sla || !sla.roles) return sla;
  if (sla._eff) return sla._eff;
  var hasCTG = sla.roles.some(function(r){return arBaseCode(r.length>=3?r[2]:r[0])==='CT/G';});
  var eff = sla;
  if (hasCTG){
    var drop = 0;
    var roles = sla.roles.filter(function(r){
      var b = arBaseCode(r.length>=3?r[2]:r[0]);
      if (b==='GA' || b==='GATE'){ drop += r[1]; return false; }
      return true;
    });
    eff = Object.assign({}, sla, {roles:roles, total:Math.max(0,(sla.total||0)-drop), _ctgCoversGate:true});
  }
  try { Object.defineProperty(sla,'_eff',{value:eff,enumerable:false}); } catch(e){ sla._eff=eff; }
  return eff;
}
function getSLA(airline){ return slaEffective(getSLAraw(airline)); }

// ───────────────────────────────────────────────────────────────────────
// Airline-code → Team mapping (from production)
// ───────────────────────────────────────────────────────────────────────
var AIRLINE_TO_TEAM = (function(){
  var groups = {
    'TR':  ['TR','6E','QP'],
    'QR':  ['QR','MH','DE','OM'],
    'WY':  ['WY','G9','9C','DK'],
    'JQ':  ['AI','IX','JQ','IT'],
    'KC':  ['KC','KE','OZ','NO','AF','LJ','OV'],
    'EY':  ['EY','DV','AY'],
    'CHN': ['CA','3U','MU','FM','HU','HO','HX','AQ','CZ'],
    'PG':  ['PG'],
    'SQ':  ['SQ','CX','LY'],
    'SU':  ['SU','W5','B2'],
    'EK':  ['UO','EK','FY','6B','BY'],
    'ZF':  ['ZF','LO','HH','EO','N4','G2','H4','S7','C6','WZ','HB'],
    'AK':  ['AK','QZ','8M'],
    'TK':  ['OD','VJ','SG','HY','TK','N0'],
    'PVT': ['Private','VIP','LP'],
    'WK':  ['SV','WK','KA']
  };
  var out = {};
  Object.keys(groups).forEach(function(team){
    groups[team].forEach(function(a){ out[a.toUpperCase()] = team; });
  });
  return out;
})();

// Raw `ทีม` string (slash-separated) → canonical team code
// LL/PORTER excluded for now (will add back when LL module is built)
function normalizeTeam(rawTeam) {
  if (!rawTeam) return null;
  var s = String(rawTeam).trim().toUpperCase();
  // direct match against canonical team codes
  var canon = ['TR','QR','WY','JQ','KC','EY','CHN','PG','SQ','SU','EK','ZF','AK','TK','PVT','WK'];
  if (canon.indexOf(s) >= 0) return s;
  if (s === 'CHARTER' || s === 'CHARTER TEAM') return 'CHARTER';
  if (s.indexOf('CHINA') >= 0) return 'CHN';
  // Excluded teams (PSA phase) — return null so the row is dropped
  if (s === 'PORTER' || s === 'OFFICE' || s === 'ADMIN DOC' || s === 'ADMIN PORTER'
      || s === 'PORTER CREWSIGN' || s === 'DOC'
      || s.indexOf('LOST') >= 0 || s.indexOf('PORTER LL') >= 0 || s === 'LL') return null;
  // Slash-separated: take first airline code, look up team
  var first = s.split(/[\/,]/)[0].trim();
  if (AIRLINE_TO_TEAM[first]) return AIRLINE_TO_TEAM[first];
  return null;
}

// Full position name → SUP / SNR / PSA / null(exclude)
function normalizePosition(rawPos) {
  if (!rawPos) return null;
  var s = String(rawPos).toLowerCase();
  if (s.indexOf('manager') >= 0 || s.indexOf('director') >= 0
      || s.indexOf('assist manager') >= 0 || s.indexOf('assistant manager') >= 0) return null;
  if (s.indexOf('supervisor') >= 0) return 'SUP';
  if (s.indexOf('senior passenger') >= 0 || s.indexOf('senior baggage') >= 0
      || s.indexOf('act. senior') >= 0 || s.indexOf('acting senior') >= 0) return 'SNR';
  if (s.indexOf('agent') >= 0) return 'PSA';
  if (s.indexOf('porter') >= 0) return null;  // porters tracked separately
  return null;
}

// ───────────────────────────────────────────────────────────────────────
// Entry points
// ───────────────────────────────────────────────────────────────────────
// Page load (no ?action=) serves the app itself via HtmlService, so the
// browser runs it same-origin and google.script.run carries the user's
// identity. ?action=... still returns JSON (ping / whoami / diagnostics).
function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || '';
  var date   = (e && e.parameter && e.parameter.date)   || _todayISO();
  if (!action) {
    return HtmlService.createHtmlOutputFromFile('Index')
      .setTitle('PSA-HKT Live')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  try {
    switch (action) {
      case 'ping':        return _json({ok:true, you:_me(), now:new Date().toISOString()});
      case 'whoami':      return _json(_authDiag());
      case 'rosterfile':  return _json(rosterFileInfo());
      case 'staff':       return _json({staff: pullStaff()});
      case 'flights':     return _json({flights: pullFlights(date)});
      case 'assignments': return _json({assignments: pullAssignments(date)});
      case 'bootstrap':   return _json({
        me:          _me(),
        canWrite:    isAuthorized(_me()),
        auth:        _authDiag(),
        staff:       pullStaff(),
        flights:     pullFlights(date),
        assignments: pullAssignments(date),
        teamConfig:  Object.keys(AIRLINE_TO_TEAM).reduce(function(o,k){o[k]=AIRLINE_TO_TEAM[k];return o;},{})
      });
      default: return _json({error:'unknown action: '+action});
    }
  } catch (err) {
    return _json({error: err.message || String(err), stack: err.stack});
  }
}

function doPost(e) {
  var lock = LockService.getDocumentLock();
  var body, action, actor = _me();
  try {
    body   = JSON.parse(e.postData.contents);
    action = body.action;
    if (!isAuthorized(actor)) {
      return _json({error: 'unauthorized: '+actor+' (not in Users tab or ALLOWED_WRITERS)'});
    }
    if (!lock.tryLock(8000)) {
      return _json({error: 'busy — another write in progress, retry'});
    }
    var result;
    switch (action) {
      case 'upsertAssignment': result = upsertAssignment(body, actor); break;
      case 'deleteAssignment': result = deleteAssignment(body, actor); break;
      case 'clearDay':         result = clearDay(body, actor); break;
      case 'autoAssignDay':    result = autoAssignDay(body, actor); break;
      default: throw new Error('unknown action: '+action);
    }
    _log(actor, action, JSON.stringify(body).slice(0,400));
    return _json(Object.assign({ok:true, by:actor}, result));
  } catch (err) {
    return _json({error: err.message || String(err)});
  } finally {
    try { lock.releaseLock(); } catch(e){}
  }
}

// ───────────────────────────────────────────────────────────────────────
// google.script.run API — called from the served page (same session, so
// _me() resolves and the per-user write gate works). Return plain objects.
// ───────────────────────────────────────────────────────────────────────
function bootstrapData(date) {
  date = date || _todayISO();
  return {
    me:          _me(),
    canWrite:    isAuthorized(_me()),
    auth:        _authDiag(),
    staff:       pullStaff(),
    flights:     pullFlights(date),
    assignments: pullAssignments(date),
    roster:      pullRoster(),
    teamConfig:  Object.keys(AIRLINE_TO_TEAM).reduce(function(o,k){o[k]=AIRLINE_TO_TEAM[k];return o;},{})
  };
}

function pollAssignments(date) {
  return { assignments: pullAssignments(date || _todayISO()) };
}

// ── Roster store (shift codes) — keyed "TEAM-YYYY-MM-DD-EMPID" → code ──
// Lives in a "Roster" tab of the Pax Manpower file. Lets supervisors
// plan shifts 1–3 months ahead and have it persisted to the database
// immediately, shared across all users (not just localStorage).
// Roster lives in its OWN spreadsheet (not the crowded Pax Manpower file).
// Resolution order: CFG.ROSTER_FILE_ID → ScriptProperties → create a new
// one, share it domain-wide (so every aotga.com user can read/write), and
// remember its id. The created file's URL is exposed via ?action=rosterfile
// and in whoami so the admin can find it.
function _rosterFileId() {
  if (CFG.ROSTER_FILE_ID) return CFG.ROSTER_FILE_ID;
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('ROSTER_FILE_ID');
  if (id) return id;
  var ss = SpreadsheetApp.create('PSA-HKT Roster DB (auto)');
  id = ss.getId();
  try {
    DriveApp.getFileById(id).setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.EDIT);
  } catch (e) { /* sharing may need manual step — logged below */ }
  props.setProperty('ROSTER_FILE_ID', id);
  _log(_me(), 'createRosterFile', id + ' ' + ss.getUrl());
  return id;
}

function rosterFileInfo() {
  var id = _rosterFileId();
  return { id: id, url: 'https://docs.google.com/spreadsheets/d/' + id + '/edit' };
}

function _getOrCreateRosterSheet() {
  var ss = SpreadsheetApp.openById(_rosterFileId());
  var sh = ss.getSheetByName(CFG.ROSTER_TAB) || ss.getSheets()[0];
  if (!sh || sh.getName() !== CFG.ROSTER_TAB) {
    sh = ss.getSheetByName(CFG.ROSTER_TAB);
    if (!sh) sh = ss.insertSheet(CFG.ROSTER_TAB);
  }
  if (sh.getLastRow() === 0) {
    sh.appendRow(['Key', 'Code', 'At', 'By']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function pullRoster() {
  var sh = _getOrCreateRosterSheet();
  var values = sh.getDataRange().getValues();
  if (values.length < 2) return {};
  var out = {};
  for (var r = 1; r < values.length; r++) {
    var key  = String(values[r][0] || '').trim();
    var code = String(values[r][1] || '').trim();
    if (key && code) out[key] = code;
  }
  return out;
}

// body: { cells: [ {key, code}, ... ] }  — code '' / null = delete the cell
function saveRoster(body) {
  var actor = _me();
  if (!isAuthorized(actor)) throw new Error('unauthorized: ' + actor + ' (not in Users tab or ALLOWED_WRITERS)');
  var cells = (body && body.cells) || [];
  if (!cells.length) return {ok:true, n:0};
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(8000)) throw new Error('busy — another write in progress, retry');
  try {
    var sh = _getOrCreateRosterSheet();
    var values = sh.getDataRange().getValues();
    var rowByKey = {};
    for (var r = 1; r < values.length; r++) {
      var k = String(values[r][0] || '').trim();
      if (k) rowByKey[k] = r + 1;   // 1-based sheet row
    }
    var now = new Date().toISOString();
    var appendRows = [];
    var deleteRows = [];
    cells.forEach(function(c){
      var key  = String(c.key || '').trim();
      if (!key) return;
      var code = c.code == null ? '' : String(c.code).trim();
      var existing = rowByKey[key];
      if (code === '') {
        if (existing) deleteRows.push(existing);
      } else if (existing) {
        sh.getRange(existing, 1, 1, 4).setValues([[key, code, now, actor]]);
      } else {
        appendRows.push([key, code, now, actor]);
      }
    });
    if (appendRows.length) {
      sh.getRange(sh.getLastRow() + 1, 1, appendRows.length, 4).setValues(appendRows);
    }
    // delete bottom-up so row indices stay valid
    deleteRows.sort(function(a,b){return b-a;}).forEach(function(rw){ sh.deleteRow(rw); });
    _log(actor, 'saveRoster', cells.length + ' cells');
    return {ok:true, n:cells.length, by:actor};
  } finally { try { lock.releaseLock(); } catch(e){} }
}

function writeAssignment(body) {
  var actor = _me();
  if (!isAuthorized(actor)) throw new Error('unauthorized: ' + actor + ' (not in Users tab or ALLOWED_WRITERS)');
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(8000)) throw new Error('busy — another write in progress, retry');
  try {
    var r = upsertAssignment(body, actor);
    _log(actor, 'upsertAssignment', JSON.stringify(body).slice(0,400));
    return Object.assign({ok:true, by:actor}, r);
  } finally { try { lock.releaseLock(); } catch(e){} }
}

function removeAssignment(body) {
  var actor = _me();
  if (!isAuthorized(actor)) throw new Error('unauthorized: ' + actor + ' (not in Users tab or ALLOWED_WRITERS)');
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(8000)) throw new Error('busy — another write in progress, retry');
  try {
    var r = deleteAssignment(body, actor);
    _log(actor, 'deleteAssignment', JSON.stringify(body).slice(0,400));
    return Object.assign({ok:true, by:actor}, r);
  } finally { try { lock.releaseLock(); } catch(e){} }
}

// ───────────────────────────────────────────────────────────────────────
// READ — Staff
// ───────────────────────────────────────────────────────────────────────
function pullStaff() {
  var ss = SpreadsheetApp.openById(CFG.STAFF_FILE_ID);
  var sh = CFG.STAFF_TAB ? ss.getSheetByName(CFG.STAFF_TAB) : ss.getSheets()[0];
  if (!sh) throw new Error('Staff tab not found: '+CFG.STAFF_TAB);
  var values = sh.getDataRange().getValues();
  if (values.length < 2) return [];

  // Find header row in top-3 rows
  var hdrIdx = _findHeaderRow(values, ['รหัสพนักงาน','EmpID','Employee']);
  var headers = values[hdrIdx].map(function(h){return String(h||'').trim();});
  var col = _colMap(headers, {
    id:       ['รหัสพนักงาน','EmpID','Employee ID','ID','รหัส'],
    team:     ['ทีม','Team','สังกัด'],
    pos:      ['ตำแหน่ง','Position','Title-Pos'],
    fname:    ['Name','First Name','ชื่อ(English)','ชื่อ'],
    lname:    ['Surname','Last Name','สกุล(English)','สกุล'],
    fnameTh:  ['ชื่อ(ไทย)','ชื่อ(Thai)','ชื่อไทย'],
    lnameTh:  ['สกุล(ไทย)','สกุล(Thai)','สกุลไทย'],
    status:   ['สถานะ','Status','Active'],
    title:    ['คำนำหน้าชื่อ(ไทย)','Title','คำนำหน้า']
  });

  var out = [];
  for (var r = hdrIdx + 1; r < values.length; r++) {
    var row = values[r];
    var id   = String(_get(row, col.id, '')).replace(/\.0$/,'').trim();
    var pos  = normalizePosition(_get(row, col.pos, ''));
    var team = normalizeTeam(_get(row, col.team, ''));
    var stat = String(_get(row, col.status, '')).trim();
    if (!id || !pos || !team) continue;
    if (stat && stat.toLowerCase() !== 'active') continue;
    out.push({
      i:       id,
      n:       String(_get(row, col.fname, '')).trim(),
      ln:      String(_get(row, col.lname, '')).trim(),
      nth:     String(_get(row, col.fnameTh, '')).trim(),
      lnth:    String(_get(row, col.lnameTh, '')).trim(),
      p:       pos,
      t:       team,
      title:   String(_get(row, col.title, '')).trim(),
      active:  true
    });
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────
// READ — Flights (one day)
// ───────────────────────────────────────────────────────────────────────
function pullFlights(date) {
  var ss = SpreadsheetApp.openById(CFG.FLIGHT_FILE_ID);
  var sh = CFG.FLIGHT_TAB ? ss.getSheetByName(CFG.FLIGHT_TAB) : ss.getSheets()[0];
  if (!sh) throw new Error('Flight tab not found');
  var values = sh.getDataRange().getValues();
  if (values.length < 2) return [];

  var hdrIdx = _findHeaderRow(values, ['Airlines','FLT','Flight','Date']);
  var headers = values[hdrIdx].map(function(h){return String(h||'').trim();});
  var col = _colMap(headers, {
    date:    ['Date','Flight Date','flight_date','วันที่'],
    airline: ['Airlines','Airline','airline'],
    flt:     ['FLT.No','FLT No','Flight','Flight No','flight_no'],
    sta:     ['STA','Arrival','arr_time'],
    std:     ['STD','Departure','dep_time'],
    route:   ['Routing','Route','From-To'],
    type:    ['Type','A/C Type','aircraft','Aircraft'],
    pax:     ['PAX','Pax','Passengers'],
    bay:     ['Bay','Stand'],
    gate:    ['Gate']
  });

  var targetISO = _toISO(date);
  var out = [];
  for (var r = hdrIdx + 1; r < values.length; r++) {
    var row = values[r];
    var rowDate = _toISO(_get(row, col.date, ''));
    if (targetISO && rowDate && rowDate !== targetISO) continue;
    var airline = String(_get(row, col.airline, '')).trim().toUpperCase();
    var flt     = String(_get(row, col.flt, '')).trim().toUpperCase();
    if (!flt) continue;
    var team = AIRLINE_TO_TEAM[airline] || normalizeTeam(airline);
    if (!team) continue;
    out.push({
      id:           team+'-'+rowDate+'-'+flt,     // STABLE composite key (no row-index!)
      flight_no:    flt,
      flight_date:  rowDate,
      airline:      airline,
      team:         team,
      arr_time:     _toHHMM(_get(row, col.sta, '')),
      dep_time:     _toHHMM(_get(row, col.std, '')),
      routing:      String(_get(row, col.route, '')).trim(),
      aircraft:     String(_get(row, col.type, '')).trim(),
      pax:          parseInt(_get(row, col.pax, 0), 10) || 0,
      bay:          String(_get(row, col.bay, '')).trim(),
      gate:         String(_get(row, col.gate, '')).trim()
    });
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────
// READ — Assignments (one day, flat schema)
// ───────────────────────────────────────────────────────────────────────
function pullAssignments(date) {
  var iso  = _toISO(date);
  var sh   = _getOrCreateDateTab(iso);
  if (!sh) return {};
  var values = sh.getDataRange().getValues();
  if (values.length < 2) return {};
  var hdr = values[0].map(function(h){return String(h||'').trim();});
  var col = _colMap(hdr, {
    date:'Date', team:'Team', flight:'Flight', fi:'FI',
    role:'Role', slot:'Slot', emp:'EmpID', name:'EmpName', at:'At', by:'By'
  });
  // Build into HTML's expected shape: { "team-YYYY-MM-DD-flightId": { role: [empId,...] } }
  var out = {};
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    if (!row.some(function(c){return String(c).trim();})) continue;
    var d    = _toISO(_get(row, col.date,''));
    var t    = String(_get(row, col.team,'')).trim();
    var flt  = String(_get(row, col.flight,'')).trim();
    var role = String(_get(row, col.role,'')).trim();
    var slot = parseInt(_get(row, col.slot,0), 10) || 0;
    var emp  = String(_get(row, col.emp,'')).replace(/\.0$/,'').trim();
    if (!d || !t || !flt || !role || !emp) continue;
    var key = t+'-'+d+'-'+flt;
    if (!out[key]) out[key] = {};
    if (!out[key][role]) out[key][role] = [];
    while (out[key][role].length <= slot) out[key][role].push(null);
    out[key][role][slot] = emp;
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────
// WRITE — upsert one assignment slot
// ───────────────────────────────────────────────────────────────────────
function upsertAssignment(body, actor) {
  // body: {date, team, flight, role, slot, empId, empName}
  var iso = _toISO(body.date);
  var sh  = _getOrCreateDateTab(iso);
  var values = sh.getDataRange().getValues();
  var hdr = values[0].map(function(h){return String(h||'').trim();});
  var col = _colMap(hdr, {
    date:'Date', team:'Team', flight:'Flight', fi:'FI',
    role:'Role', slot:'Slot', emp:'EmpID', name:'EmpName', at:'At', by:'By'
  });

  // Find existing row with matching composite key
  var slotN = parseInt(body.slot,10) || 0;
  var foundRow = -1;
  for (var r = 1; r < values.length; r++) {
    if (String(_get(values[r], col.team,'')).trim() === body.team
        && String(_get(values[r], col.flight,'')).trim() === body.flight
        && String(_get(values[r], col.role,'')).trim() === body.role
        && (parseInt(_get(values[r], col.slot,0),10)||0) === slotN) {
      foundRow = r; break;
    }
  }
  var newRow = _buildRow(hdr, {
    Date:    iso,
    Team:    body.team,
    Flight:  body.flight,
    FI:      body.fi || '',
    Role:    body.role,
    Slot:    slotN,
    EmpID:   body.empId,
    EmpName: body.empName || '',
    At:      new Date().toISOString(),
    By:      actor
  });
  if (foundRow > 0) {
    sh.getRange(foundRow+1, 1, 1, hdr.length).setValues([newRow]);
    return {updated: 1, row: foundRow+1};
  }
  sh.appendRow(newRow);
  return {inserted: 1};
}

// ───────────────────────────────────────────────────────────────────────
// WRITE — delete one assignment slot
// ───────────────────────────────────────────────────────────────────────
function deleteAssignment(body, actor) {
  var iso = _toISO(body.date);
  var sh  = _getOrCreateDateTab(iso);
  var values = sh.getDataRange().getValues();
  var hdr = values[0].map(function(h){return String(h||'').trim();});
  var col = _colMap(hdr, {team:'Team', flight:'Flight', role:'Role', slot:'Slot'});
  var slotN = parseInt(body.slot,10) || 0;
  for (var r = values.length-1; r >= 1; r--) {
    if (String(_get(values[r], col.team,'')).trim() === body.team
        && String(_get(values[r], col.flight,'')).trim() === body.flight
        && String(_get(values[r], col.role,'')).trim() === body.role
        && (parseInt(_get(values[r], col.slot,0),10)||0) === slotN) {
      sh.deleteRow(r+1);
      return {deleted: 1, row: r+1};
    }
  }
  return {deleted: 0};
}

// ───────────────────────────────────────────────────────────────────────
// WRITE — clear all assignments for a day (optionally one team)
// ───────────────────────────────────────────────────────────────────────
function clearDay(body, actor) {
  // body: {date, team?}  — team optional (clear whole day if omitted)
  var iso = _toISO(body.date);
  var sh  = _getOrCreateDateTab(iso);
  var lastRow = sh.getLastRow();
  if (lastRow <= 1) return {cleared: 0};
  if (!body.team) {
    sh.getRange(2,1,lastRow-1,sh.getLastColumn()).clearContent();
    return {cleared: lastRow-1};
  }
  var values = sh.getDataRange().getValues();
  var hdr = values[0].map(function(h){return String(h||'').trim();});
  var teamCol = hdr.indexOf('Team');
  var count = 0;
  for (var r = values.length-1; r >= 1; r--) {
    if (String(values[r][teamCol]||'').trim() === body.team) {
      sh.deleteRow(r+1); count++;
    }
  }
  return {cleared: count};
}

// ───────────────────────────────────────────────────────────────────────
// WRITE — server-side auto-assigner (atomic via LockService)
//
// Ported from HTML's solveDay() — open assignment mode:
//   • Eligible pool: active staff with position SUP/SNR/PSA
//   • Try home team first (sorted PSA→SNR→SUP to balance OT), then cross-team
//   • Each flight has SLA-derived time window [brief, post]
//   • Staff cannot overlap two flights' windows
//   • Existing assignments (manual ones) are preserved
//   • Returns {assigned, violations, batchInserted}
// ───────────────────────────────────────────────────────────────────────
function autoAssignDay(body, actor) {
  var iso = _toISO(body.date);
  if (!iso) throw new Error('autoAssignDay: invalid date '+body.date);
  var team = body.team || null;   // null = all teams

  // 1. Load fresh state from Sheets (inside lock — atomic snapshot)
  var allFlights = pullFlights(iso);
  var flights    = team ? allFlights.filter(function(f){return f.team===team;}) : allFlights;
  if (!flights.length) return {assigned:0, violations:[], note:'no flights for '+iso+(team?' team='+team:'')};

  var allStaff = pullStaff();
  var pool = allStaff.filter(function(s){return s.active && ['SUP','SNR','PSA'].indexOf(s.p) >= 0;});

  var existingAsn = pullAssignments(iso);  // {key: {role: [empId,...]}}

  // 2. Sort flights by briefing time (earliest first)
  flights.forEach(function(f){ f._tl = computeTL(f); });
  flights.sort(function(a,b){ return (a._tl ? a._tl.brief : 0) - (b._tl ? b._tl.brief : 0); });

  // 3. Build busy windows from EXISTING assignments (so we don't double-book)
  var busy = {};   // {empId: [{start, end, flightKey}]}
  function isBusy(id, s, e){ var w=busy[id]||[]; return w.some(function(x){return s<x.end && e>x.start;}); }
  function lockBusy(id, s, e, fk){ if(!busy[id])busy[id]=[]; busy[id].push({start:s,end:e,flightKey:fk}); }
  Object.keys(existingAsn).forEach(function(fk){
    var parts = fk.split('-');
    // key format: team-YYYY-MM-DD-FLIGHTNO → team is parts[0], rest is date+flight
    var flightInState = allFlights.find(function(f){return f.id===fk;});
    if (!flightInState) return;
    var tl = computeTL(flightInState); if (!tl) return;
    var fa = existingAsn[fk];
    Object.keys(fa).forEach(function(r){
      (fa[r]||[]).forEach(function(sid){
        if (sid) lockBusy(sid, tl.brief, tl.post, fk);
      });
    });
  });

  // 4. For each flight, fill missing slots greedy by role-area priority
  var newAssignments = [];   // each: {date, team, flight, role, slot, empId, empName}
  var violations = [];

  flights.forEach(function(f){
    var sla = getSLA(f.airline);
    var tl  = f._tl;
    if (!tl) return;
    var existing = existingAsn[f.id] || {};
    var usedThisFlight = {};
    Object.keys(existing).forEach(function(r){
      (existing[r]||[]).forEach(function(sid){if(sid)usedThisFlight[sid]=true;});
    });

    // ── Role priority: ALL(SUP) → CI → ARR → GATE  (covers critical roles first)
    var areaPriority = {ALL:0, CI:1, ARR:2, GATE:3};
    var sortedRoles = sla.roles.slice().sort(function(a,b){
      return (areaPriority[a[3]]||9) - (areaPriority[b[3]]||9);
    });

    sortedRoles.forEach(function(r){
      var label = r[0], count = r[1], jobCode = r[2];
      var have  = (existing[jobCode]||[]).filter(function(x){return x;}).length;
      var need  = count - have;
      for (var slot = have; slot < count; slot++) {
        var cand = pickCandidate(pool, f.team, jobCode, tl.brief, tl.post, usedThisFlight, busy);
        if (!cand) {
          violations.push({date:iso, flight:f.flight_no, team:f.team, role:jobCode, slot:slot, reason:'no candidate available'});
          break;
        }
        newAssignments.push({
          date:iso, team:f.team, flight:f.flight_no, role:jobCode, slot:slot,
          empId:cand.i, empName:cand.n+' '+cand.ln, fi:f.id
        });
        usedThisFlight[cand.i] = true;
        lockBusy(cand.i, tl.brief, tl.post, f.id);
      }
    });
  });

  // 5. Batch-write new assignments to Sheet
  if (newAssignments.length) {
    var sh = _getOrCreateDateTab(iso);
    var hdr = sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0]
                .map(function(h){return String(h||'').trim();});
    var rows = newAssignments.map(function(a){
      return _buildRow(hdr, {
        Date: iso, Team: a.team, Flight: a.flight, FI: a.fi || '',
        Role: a.role, Slot: a.slot, EmpID: a.empId, EmpName: a.empName,
        At: new Date().toISOString(), By: actor
      });
    });
    sh.getRange(sh.getLastRow()+1, 1, rows.length, hdr.length).setValues(rows);
  }

  return {
    assigned: newAssignments.length,
    violations: violations,
    flightsProcessed: flights.length,
    poolSize: pool.length
  };
}

// ── Position → Role eligibility + priority (mirrors AR_RULES in Index.html)
// Positions normalized to SUP / SNR / PSA. Array order = pick priority.
// CT/G covers GATE: roles are filled CI→GATE (areaPriority in autoAssignDay)
// and usedThisFlight blocks re-using one person, so a CT/G person is never
// also counted as a separate gate agent for the same flight.
var AR_RULES = {
  'SUP' : ['SUP'],
  'CT/G': ['SUP','SNR','PSA'],
  'GA'  : ['PSA','SNR','SUP'],
  'GATE': ['PSA','SNR','SUP'],
  'GM'  : ['SNR','PSA','SUP'],
  'ARR' : ['PSA','SNR'],
  'STBY': ['PSA','SNR','SUP'],
  'FC'  : ['SUP','SNR'],
  'CF'  : ['SUP','SNR'],
  'SOD' : ['SUP','SNR'],
  'DEFAULT': ['SUP','SNR','PSA']
};
function arBaseCode(code){ return String(code||'').replace(/\d+$/,'').toUpperCase(); }
function arRoleOrder(code){ return AR_RULES[arBaseCode(code)] || AR_RULES.DEFAULT; }

// Pick best candidate for a role at a team — try home, then cross-team
function pickCandidate(pool, team, jobCode, brief, post, usedThisFlight, busy) {
  // Position priority is role-specific (SUP-only / agent-first / SNR-first)
  var posOrder = arRoleOrder(jobCode);
  function isBusy(id){ var w=busy[id]||[]; return w.some(function(x){return brief<x.end && post>x.start;}); }
  function candidatesAt(t, p) {
    return pool.filter(function(s){
      return s.t===t && s.p===p && !usedThisFlight[s.i] && !isBusy(s.i);
    });
  }
  // Home team first
  for (var i = 0; i < posOrder.length; i++) {
    var c = candidatesAt(team, posOrder[i]);
    if (c.length) return c[0];
  }
  // Cross-team fallback
  for (var j = 0; j < posOrder.length; j++) {
    var p = posOrder[j];
    var x = pool.filter(function(s){
      return s.t !== team && s.p === p && !usedThisFlight[s.i] && !isBusy(s.i);
    });
    if (x.length) return Object.assign({}, x[0], {fromOther:true});
  }
  return null;
}

// Compute time window for a flight: [brief, post] in minutes from midnight
function computeTL(flight) {
  var sla = getSLAraw(flight.airline);
  var std = _parseHHMM(flight.dep_time);
  if (std == null) return null;
  return {
    brief: std + sla.ci - sla.brief,
    open:  std + sla.ci,
    close: std + sla.cc,
    gate:  std + sla.go,
    std:   std,
    post:  std + sla.post
  };
}

function _parseHHMM(s) {
  if (!s) return null;
  var m = String(s).match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return parseInt(m[1],10)*60 + parseInt(m[2],10);
}

// ───────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────
function _me() {
  try { return Session.getActiveUser().getEmail() || ''; }
  catch(e){ return ''; }
}

function isAuthorized(email) {
  if (!email) return false;
  if (CFG.ALLOWED_WRITERS && CFG.ALLOWED_WRITERS.length) {
    return CFG.ALLOWED_WRITERS.indexOf(email) >= 0;
  }
  if (!CFG.MASTER_FILE_ID) return true;  // no gate — allow domain user
  try {
    var ss = SpreadsheetApp.openById(CFG.MASTER_FILE_ID);
    var sh = ss.getSheetByName(CFG.USERS_TAB);
    if (!sh) return true;
    var values = sh.getDataRange().getValues();
    var emailCol = values[0].indexOf('Email');
    if (emailCol < 0) return true;
    for (var r = 1; r < values.length; r++) {
      if (String(values[r][emailCol]||'').trim().toLowerCase() === email.toLowerCase()) return true;
    }
    return false;
  } catch(e){ return true; }
}

// Step-by-step explanation of WHY canWrite is true/false.
// Read-only & safe to expose — helps diagnose deployment / Users-tab issues.
function _authDiag() {
  var active = '', effective = '';
  try { active    = Session.getActiveUser().getEmail() || ''; } catch(e){}
  try { effective = Session.getEffectiveUser().getEmail() || ''; } catch(e){}

  var d = {
    activeUser:    active,
    effectiveUser: effective,
    allowedWritersGate: !!(CFG.ALLOWED_WRITERS && CFG.ALLOWED_WRITERS.length),
    masterFileSet: !!CFG.MASTER_FILE_ID,
    usersTabFound: false,
    emailColFound: false,
    inUsersTab:    false,
    canWrite:      false,
    reason:        ''
  };

  if (!active) {
    d.reason = 'activeUser is empty — web app is NOT running as "Execute as: User accessing the web app", '
             + 'or access is not restricted to the domain. Google returns no email for anonymous access. '
             + 'Re-deploy: Execute as = User accessing the web app, Who has access = Anyone within aotga.com.';
    d.canWrite = false;
    return d;
  }
  if (d.allowedWritersGate) {
    d.canWrite = CFG.ALLOWED_WRITERS.indexOf(active) >= 0;
    d.reason   = d.canWrite ? 'in ALLOWED_WRITERS' : active + ' not in ALLOWED_WRITERS list';
    return d;
  }
  if (!CFG.MASTER_FILE_ID) {
    d.canWrite = true;
    d.reason   = 'no MASTER_FILE_ID gate — domain user allowed';
    return d;
  }
  try {
    var ss = SpreadsheetApp.openById(CFG.MASTER_FILE_ID);
    var sh = ss.getSheetByName(CFG.USERS_TAB);
    if (!sh) {
      d.canWrite = true;
      d.reason   = 'Users tab "' + CFG.USERS_TAB + '" not found — gate open, domain user allowed';
      return d;
    }
    d.usersTabFound = true;
    var values   = sh.getDataRange().getValues();
    var emailCol = values[0].indexOf('Email');
    if (emailCol < 0) {
      d.canWrite = true;
      d.reason   = 'No "Email" column header in Users tab — gate open, domain user allowed';
      return d;
    }
    d.emailColFound = true;
    for (var r = 1; r < values.length; r++) {
      if (String(values[r][emailCol]||'').trim().toLowerCase() === active.toLowerCase()) {
        d.inUsersTab = true; break;
      }
    }
    d.canWrite = d.inUsersTab;
    d.reason   = d.inUsersTab
      ? active + ' found in Users tab'
      : active + ' NOT in Users tab "' + CFG.USERS_TAB + '" (Email column) — add this email there to grant write access';
    return d;
  } catch(err) {
    d.canWrite = true;
    d.reason   = 'Users-tab check threw (' + (err.message||err) + ') — fail-open, domain user allowed';
    return d;
  }
}

function _log(user, action, detail) {
  try {
    var ss = SpreadsheetApp.openById(CFG.MASTER_FILE_ID || CFG.ASSIGNMENT_FILE_ID);
    var sh = ss.getSheetByName(CFG.LOGS_TAB) ||
             ss.insertSheet(CFG.LOGS_TAB).appendRow(['Timestamp','User','Action','Detail']) &&
             ss.getSheetByName(CFG.LOGS_TAB);
    sh.appendRow([new Date(), user, action, detail]);
  } catch(e){}
}

function _getOrCreateDateTab(iso) {
  var ss = SpreadsheetApp.openById(CFG.ASSIGNMENT_FILE_ID);
  var tabName = _fmtTab(iso);
  var sh = ss.getSheetByName(tabName);
  if (!sh) {
    sh = ss.insertSheet(tabName);
    sh.appendRow(CFG.ASSIGNMENT_HEADERS);
    sh.setFrozenRows(1);
  }
  return sh;
}

function _fmtTab(iso) {
  // ddMMM format → "13MAY"  (matches BotConfig DATE_TAB_FORMAT)
  var d = new Date(iso);
  if (isNaN(d)) return iso;
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'ddMMM').toUpperCase();
}

function _toISO(v) {
  if (!v) return '';
  if (v instanceof Date && !isNaN(v)) {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
  // try dd/MM/yyyy or dd-MM-yyyy
  var m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (m) {
    var y = m[3].length === 2 ? '20'+m[3] : m[3];
    return y+'-'+_p(m[2])+'-'+_p(m[1]);
  }
  var dt = new Date(s);
  if (!isNaN(dt)) return Utilities.formatDate(dt, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return '';
}

function _toHHMM(v) {
  if (!v) return '';
  if (v instanceof Date && !isNaN(v)) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'HH:mm');
  var s = String(v).trim();
  var m = s.match(/(\d{1,2}):?(\d{2})/);
  if (m) return _p(m[1])+':'+_p(m[2]);
  return s;
}

function _todayISO() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function _p(n) { n = String(n); return n.length < 2 ? '0'+n : n; }

function _findHeaderRow(values, markers) {
  for (var i = 0; i < Math.min(5, values.length); i++) {
    if (values[i].some(function(c){
      var s = String(c||'');
      return markers.some(function(m){return s.indexOf(m) >= 0;});
    })) return i;
  }
  return 0;
}

function _colMap(headers, want) {
  var out = {};
  Object.keys(want).forEach(function(k){
    var candidates = [].concat(want[k]);
    for (var j = 0; j < candidates.length; j++) {
      var idx = headers.indexOf(candidates[j]);
      if (idx >= 0) { out[k] = idx; return; }
      // case-insensitive partial
      for (var h = 0; h < headers.length; h++) {
        if (String(headers[h]).toLowerCase().indexOf(String(candidates[j]).toLowerCase()) >= 0) {
          out[k] = h; return;
        }
      }
    }
    out[k] = -1;
  });
  return out;
}

function _get(row, idx, dflt) {
  if (idx < 0 || idx == null) return dflt;
  return row[idx] != null ? row[idx] : dflt;
}

function _buildRow(headers, valuesByHeader) {
  return headers.map(function(h){
    return valuesByHeader[h] != null ? valuesByHeader[h] : '';
  });
}

function _json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ───────────────────────────────────────────────────────────────────────
// Manual test helpers — run from Apps Script editor for quick checks
// ───────────────────────────────────────────────────────────────────────
function TEST_pullStaff()       { Logger.log(JSON.stringify(pullStaff().slice(0,5), null, 2)); }
function TEST_pullFlights()     { Logger.log(JSON.stringify(pullFlights(_todayISO()).slice(0,5), null, 2)); }
function TEST_pullAssignments() { Logger.log(JSON.stringify(pullAssignments(_todayISO()), null, 2)); }
function TEST_me()              { Logger.log(_me() + ' authorized=' + isAuthorized(_me())); }
function TEST_writeOne() {
  var r = upsertAssignment({
    date:'2026-05-13', team:'EK', flight:'EK374', role:'SUP', slot:0,
    empId:'2000819', empName:'Rungsinee'
  }, _me());
  Logger.log(JSON.stringify(r));
}
function TEST_autoAssign() {
  var r = autoAssignDay({date:_todayISO(), team:'EK'}, _me());
  Logger.log(JSON.stringify(r, null, 2));
}
function TEST_autoAssignAll() {
  var r = autoAssignDay({date:_todayISO()}, _me());
  Logger.log('assigned='+r.assigned+' violations='+r.violations.length+' flights='+r.flightsProcessed);
  Logger.log(JSON.stringify(r.violations.slice(0,10), null, 2));
}
