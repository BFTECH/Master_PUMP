require('dotenv').config({path:'/var/www/master_pump/.env'});
var mongoose=require('mongoose');
var fs=require('fs');
var OUT='/root/workspace/master_pump/back_2.txt';
var lines=[];
function L(s){console.log(s);lines.push(s);}

(async()=>{
  await mongoose.connect(process.env.MONGO_URI);
  var db=mongoose.connection.db;
  var tokens=db.collection('tokens');

  L('=== BONDING CURVE BACKTEST — DATA EXPLORATION ===');
  L('');

  // 1. Status counts
  L('--- STATUS DISTRIBUTION ---');
  var byStatus=await tokens.aggregate([{$group:{_id:'$status',count:{$sum:1}}},{$sort:{count:-1}}]).toArray();
  for(var i=0;i<byStatus.length;i++) L('  '+(byStatus[i]._id||'null')+': '+byStatus[i].count.toLocaleString());
  L('');

  // 2. Metrics availability
  var withMetrics=await tokens.countDocuments({'metrics.0':{$exists:true}});
  L('Tokens with metrics[]: '+withMetrics.toLocaleString());
  L('');

  // 3. Threshold crossing (2 weeks)
  var GRAD_MC=75000;
  var twoWeeks=new Date(Date.now()-14*86400000);
  L('--- BONDING CURVE THRESHOLDS (14 days, Grad MC=$75k) ---');
  L('  %    MC     Tokens  Grad  Rate');
  for(var p=40;p<=90;p+=5) {
    var mc=GRAD_MC*p/100;
    var crossed=await tokens.countDocuments({firstSeenAt:{$gte:twoWeeks},marketcap:{$gte:mc}});
    var graded=await tokens.countDocuments({firstSeenAt:{$gte:twoWeeks},marketcap:{$gte:mc},status:'graduated'});
    var rate=crossed>0?(graded/crossed*100).toFixed(1):'0';
    L('  '+p+'%  $'+(mc/1000).toFixed(0)+'k  '+String(crossed).padStart(6)+'  '+String(graded).padStart(4)+'  '+rate+'%');
  }
  L('');

  // 4. Graduated sample with metrics
  L('--- SAMPLE: 3 GRADUATED TOKENS ---');
  var sample=await tokens.find({status:'graduated'}).limit(3).toArray();
  for(var j=0;j<sample.length;j++) {
    var t=sample[j];
    L('  '+t.symbol+' ('+t.mint.substring(0,8)+'...) MC=$'+((t.marketcap||0)/1000).toFixed(1)+'k metrics='+(t.metrics?t.metrics.length:0));
    if(t.metrics && t.metrics.length>0) {
      var last5=t.metrics.slice(-5);
      for(var k=0;k<last5.length;k++) {
        var m=last5[k];
        L('    '+new Date(m.timestamp).toISOString().substring(11,19)+' MC=$'+((m.marketcap||0)/1000).toFixed(1)+'k buys='+(m.buyCount||0)+' sells='+(m.sellCount||0));
      }
    }
    L('');
  }

  // 5. All-time graduated
  var allGrad=await tokens.countDocuments({status:'graduated'});
  L('All-time graduated: '+allGrad.toLocaleString());
  L('');
  L('=== EXPLORATION COMPLETE ===');

  fs.writeFileSync(OUT, lines.join('\n'));
  await mongoose.disconnect();
  console.log('DONE');
})().catch(function(e){console.error('ERR:',e.message);process.exit(1);});
