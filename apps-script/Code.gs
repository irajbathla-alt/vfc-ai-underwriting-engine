const VFC_CONFIG = {
  ROOT_FOLDER_NAME: 'VFC AI Engine',
  OPENAI_MODEL: 'gpt-6-luna',
  OPENAI_REASONING_EFFORT: 'none',

  // PDF intake: OpenAI file input is primary. Google Drive OCR is fallback only.
  PDF_TEXT_PROVIDER: 'OPENAI_FILE_INPUT',
  PDF_TEXT_CACHE_VERSION: 'VFC-PDF-TEXT-2.2-GPT6-LUNA',
  PDF_TEXT_MAX_OUTPUT_TOKENS: 20000,
  BANK_JSON_MAX_OUTPUT_TOKENS: 30000,
  BANK_JSON_RETRY_MAX_OUTPUT_TOKENS: 50000,
  PDF_TEXT_CACHE_FOLDER_NAME: '_PDF_TEXT_CACHE',
  DRIVE_OCR_FALLBACK_ENABLED: true,
  OCR_RETRY_ATTEMPTS: 2,
  OCR_DELAY_MS: 5000,
  OCR_MIN_INTERVAL_MS: 10000,
  OCR_RATE_LIMIT_BACKOFF_MS: 20000,

  MODEL_VERSION: 'VFC-V1.3-FAST-EQUIPMENT-LEASE-INTAKE',
  MAX_SIMILAR_CASES: 10,
  STATEMENT_TEXT_LIMIT: 50000
};

function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('VFC AI Underwriting Engine')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function setupVFC() {
  const schemas = {
    'Companies': ['Company ID','Company Name','Folder ID','Folder Link','Created At'],
    'Uploads': ['Upload ID','Company ID','Company Name','Detected Period','File Name','File ID','File Link','Status','Created At'],
    'PDF Summaries': ['Upload ID','Company Name','Detected Period','File Name','Document Type','Bank Name','Account Holder','Statement Start Date','Statement End Date','Opening Balance','Closing Balance','Total Deposits','Total Withdrawals','NSF Count','Negative Balance Detected','Possible MCA Or Loan Payments','Summary','Risks','Missing Info','Created At'],
    'Batch Summaries': ['Batch ID','Company Name','Detected Period','Files Read','Earliest Statement Date','Latest Statement Date','Combined Summary','Key Findings','Risks','Missing Info','Created At'],
    'Settings': ['Key','Value'],
    'Lenders': ['Lender ID','Lender Name','Product Type','Notes','Status','Created At'],
    'Observed Lender Behaviour': ['Behaviour ID','Lender Name','Company Name','Period','Decision','Approved Amount','Decline Reason','Observed Pattern Note','Created At'],
    'Training Records': ['Training ID','Company Name','Period','Lender Name','Decision','Approved Amount','Decline Reason','Bank Summary','Key Findings','Risks','Missing Info','Created At'],
    'Structured Features': ['Feature ID','Company Name','Period','Statement Count','Months Covered','Total Deposits','Average Monthly Deposits','Total Withdrawals','Deposit Withdrawal Ratio','NSF Count','Negative Balance Flag','MCA Payment Flag','Summary Text','Updated At'],
    'Underwriting Assessments': ['Assessment ID','Model Version','Company Name','Period','Lender Name','Observed Fit','Observed Score','Confidence','Historical Cases','Similar Cases','Similar Approvals','Similar Declines','Observed Approval Rate','Low Approved Amount','High Approved Amount','Median Approved Amount','Reasoning','Risks','Created At'],
    'AI Recommendations': ['Recommendation ID','Company Name','Period','Recommended Lender','Fit Level','Reasoning','Risks','Missing Info','Created At'],
    'Deal Outcomes': ['Outcome ID','Company Name','Period','Selected Lender','AI Recommended Lender','Final Result','Funded Amount','Funded Date','Why This Lender Won','Admin Notes','Created At']
  };
  Object.keys(schemas).forEach(function(name){ ensureSheetSchema_(name, schemas[name]); });
  getOrCreateRootFolder_();
  seedDefaultLenders_();
  return {ok:true,message:'VFC Underwriting Engine setup complete. Existing data was preserved.'};
}

/**
 * Legacy generic upload is intentionally disabled.
 * Every bank statement must enter through BankRouter so bank-specific locking,
 * bank identity, reconciliation and the frozen-ledger contract cannot be bypassed.
 */
function uploadStatementBatch(companyName, files) {
  throw new Error('Legacy generic bank-statement upload is disabled. Use uploadStatementBatchByBank(bankId, companyName, files).');
}

function saveLenderDecision(payload) {
  const companyName = payload.companyName || '', period = payload.period || '', lenderName = payload.lenderName || '', decision = normalizeDecision_(payload.decision);
  const approvedAmount = decision === 'Declined' ? '' : payload.approvedAmount || '', declineReason = decision === 'Approved' ? '' : payload.declineReason || '';
  const batch = getLatestBatchSummary_(companyName, period) || {};
  appendRow_('Observed Lender Behaviour', [Utilities.getUuid(),lenderName,companyName,period,decision,approvedAmount,declineReason,payload.notes || 'Saved from VFC intake page.',new Date()]);
  appendRow_('Training Records', [Utilities.getUuid(),companyName,period,lenderName,decision,approvedAmount,declineReason,batch.combinedSummary || batch.combined_summary || '',batch.keyFindings || batch.key_findings || '',batch.risks || '',batch.missingInfo || batch.missing_info || '',new Date()]);
  upsertStructuredFeature_(companyName, period);

  // Close the learning loop immediately. Training is local Apps Script math and
  // does not require an OpenAI API key. Failure to retrain never blocks saving
  // the lender outcome; the next assessment will also refresh stale models.
  let learningModel=null,learningWarning='';
  try {
    if (typeof retrainVfcLearningModels==='function' && lenderName) learningModel=retrainVfcLearningModels(lenderName);
  } catch(e) {
    learningWarning=String(e&&e.message||e);
    console.warn('VFC learning retrain warning: '+learningWarning);
  }

  return {
    ok:true,
    message:'Historical lender outcome saved to the VFC training dataset and learning model refreshed.',
    learningModel:learningModel,
    learningWarning:learningWarning
  };
}

function rebuildStructuredFeatures() {
  setupVFC(); const pairs = {};
  getSheetObjects_('PDF Summaries').forEach(function(row){ const company=row.companyName||'', period=row.detectedPeriod||''; if(company)pairs[normalizeKey_(company,period)]={companyName:company,period:period}; });
  collectHistoricalOutcomes_().forEach(function(row){ if(row.companyName)pairs[normalizeKey_(row.companyName,row.period)]={companyName:row.companyName,period:row.period||''}; });
  let updated=0; Object.keys(pairs).forEach(function(key){upsertStructuredFeature_(pairs[key].companyName,pairs[key].period);updated++;});
  return {ok:true,recordsUpdated:updated,message:'Structured historical features rebuilt.'};
}

function buildFeaturesForCase_(companyName, period) {
  const pdfRows=getSheetObjects_('PDF Summaries').filter(function(row){return sameText_(row.companyName,companyName)&&(!period||sameText_(row.detectedPeriod,period));});
  const batch=getLatestBatchSummary_(companyName,period)||{}; if(!pdfRows.length&&!batch.companyName)return null;
  const starts=pdfRows.map(function(row){return parseDateSafe_(row.statementStartDate);}).filter(Boolean), ends=pdfRows.map(function(row){return parseDateSafe_(row.statementEndDate);}).filter(Boolean);
  const monthsCovered=estimateMonthsCovered_(starts,ends,pdfRows.length), totalDeposits=pdfRows.reduce(function(sum,row){return sum+toNumber_(row.totalDeposits);},0), totalWithdrawals=pdfRows.reduce(function(sum,row){return sum+toNumber_(row.totalWithdrawals);},0), nsfCount=pdfRows.reduce(function(sum,row){return sum+toNumber_(row.nsfCount);},0);
  const negativeFlag=pdfRows.some(function(row){return truthyFlag_(row.negativeBalanceDetected);})?1:0, mcaFlag=pdfRows.some(function(row){return hasMeaningfulMca_(row.possibleMcaOrLoanPayments);})?1:0;
  return {companyName:companyName,period:period||(pdfRows[0]?pdfRows[0].detectedPeriod:''),statementCount:pdfRows.length,monthsCovered:monthsCovered,totalDeposits:round2_(totalDeposits),averageMonthlyDeposits:round2_(totalDeposits/Math.max(monthsCovered,1)),totalWithdrawals:round2_(totalWithdrawals),depositWithdrawalRatio:round2_(totalWithdrawals?totalDeposits/totalWithdrawals:totalDeposits?10:0),nsfCount:nsfCount,negativeBalanceFlag:negativeFlag,mcaPaymentFlag:mcaFlag,summaryText:cleanCell_([batch.combinedSummary||batch.combined_summary||'',batch.keyFindings||batch.key_findings||'',batch.risks||''])};
}

function upsertStructuredFeature_(companyName, period) {
  const features=buildFeaturesForCase_(companyName,period); if(!features)return null;
  const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Structured Features'), values=sheet.getDataRange().getValues(); let rowNumber=0;
  for(let i=1;i<values.length;i++){if(sameText_(values[i][1],companyName)&&sameText_(values[i][2],period)){rowNumber=i+1;break;}}
  const row=[Utilities.getUuid(),companyName,period,features.statementCount,features.monthsCovered,features.totalDeposits,features.averageMonthlyDeposits,features.totalWithdrawals,features.depositWithdrawalRatio,features.nsfCount,features.negativeBalanceFlag,features.mcaPaymentFlag,features.summaryText,new Date()].map(cleanCell_);
  if(rowNumber){row[0]=values[rowNumber-1][0]||row[0];sheet.getRange(rowNumber,1,1,row.length).setValues([row]);}else sheet.appendRow(row); return features;
}

function collectHistoricalOutcomes_() {
  let rows=[]; ['Training Records','Observed Lender Behaviour','Lender Decisions'].forEach(function(sheetName){getSheetObjects_(sheetName).forEach(function(row){rows.push({companyName:row.companyName||'',period:row.period||row.detectedPeriod||'',lenderName:row.lenderName||'',decision:row.decision||row.finalResult||'',approvedAmount:row.approvedAmount||row.fundedAmount||'',declineReason:row.declineReason||'',createdAt:row.createdAt||''});});});
  const seen={}; return rows.filter(function(row){return row.companyName&&row.lenderName&&row.decision;}).filter(function(row){const key=[row.companyName,row.period,row.lenderName,row.decision,row.approvedAmount,row.declineReason].map(function(v){return String(v).trim().toLowerCase();}).join('|');if(seen[key])return false;seen[key]=true;return true;});
}

function vfcPdfContentHash_(blob){
  const bytes=Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,blob.getBytes());
  return bytes.map(function(b){const n=b<0?b+256:b;return('0'+n.toString(16)).slice(-2);}).join('');
}

function vfcPdfTextCacheKey_(blob){
  const version=String(VFC_CONFIG.PDF_TEXT_CACHE_VERSION||'VFC-PDF-TEXT-1').replace(/[^A-Za-z0-9._-]/g,'_');
  return version+'_'+vfcPdfContentHash_(blob);
}

function vfcGetOcrCacheFolder_(){
  // Backward-compatible helper name. This folder now stores provider-neutral PDF text.
  return getOrCreateSubFolder_(getOrCreateRootFolder_(),VFC_CONFIG.PDF_TEXT_CACHE_FOLDER_NAME||'_PDF_TEXT_CACHE');
}

function vfcGetCachedOcrText_(cacheKey){
  if(!cacheKey)return'';
  try{
    const files=vfcGetOcrCacheFolder_().getFilesByName(cacheKey+'.txt');
    if(!files.hasNext())return'';
    return String(files.next().getBlob().getDataAsString('UTF-8')||'');
  }catch(e){return'';}
}

function vfcPutCachedOcrText_(cacheKey,text){
  const value=String(text||'');
  if(!cacheKey||!value.trim())return;
  try{
    const folder=vfcGetOcrCacheFolder_(),name=cacheKey+'.txt',files=folder.getFilesByName(name);
    if(files.hasNext()){files.next().setContent(value);return;}
    folder.createFile(name,value,MimeType.PLAIN_TEXT);
  }catch(e){}
}

function vfcOpenAiResponseText_(body){
  if(!body)return'';
  if(typeof body.output_text==='string'&&body.output_text.trim())return body.output_text;
  const parts=[],out=Array.isArray(body.output)?body.output:[];
  out.forEach(function(item){
    const content=Array.isArray(item&&item.content)?item.content:[];
    content.forEach(function(part){
      if(part&&typeof part.text==='string'&&part.text.trim())parts.push(part.text);
    });
  });
  return parts.join('\n');
}

/**
 * Primary PDF text provider.
 * The output is a provider-neutral transcript. It is cached by PDF SHA-256 + extractor version,
 * so changing the extraction contract never reuses stale Google/OAI transcripts.
 */
function vfcExtractPdfTextWithOpenAI_(pdfBlob,fileName){
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');

  const safeName=String(fileName||pdfBlob.getName()||'statement.pdf');
  let openAiFileId='';
  try{
    const upload=UrlFetchApp.fetch('https://api.openai.com/v1/files',{
      method:'post',
      headers:{Authorization:'Bearer '+apiKey},
      payload:{purpose:'user_data',file:pdfBlob.setName(safeName)},
      muteHttpExceptions:true
    });

    const uploadCode=upload.getResponseCode(),uploadText=upload.getContentText();
    let uploadBody={};
    try{uploadBody=JSON.parse(uploadText);}catch(e){}
    if(uploadCode<200||uploadCode>=300||!uploadBody.id){
      const msg=uploadBody&&uploadBody.error&&uploadBody.error.message?uploadBody.error.message:uploadText;
      throw new Error('OpenAI PDF upload failed (HTTP '+uploadCode+'): '+String(msg||'unknown error'));
    }
    openAiFileId=String(uploadBody.id);

    const prompt=[
      'Transcribe this bank-statement PDF into plain text for deterministic banking software.',
      'FACT TRANSCRIPTION ONLY. Do not summarize, classify, calculate, underwrite, infer or omit transactions.',
      'Return plain text only: no Markdown, no bullets, no code fences.',
      'Preserve every printed statement date, account number, account-summary line, transaction date, description, amount, debit/credit column and running balance that is visibly readable.',
      'Keep Account Summary wording as close to the PDF as possible, including transaction counts in parentheses and signs on totals.',
      'For EVERY Account Activity transaction row, output one explicit tagged row even when the original column spacing is readable: DATE <printed date> | DESCRIPTION <exact visible description> | DEBIT <amount or blank> | CREDIT <amount or blank> | BALANCE <printed balance or blank>.',
      'Never place the transaction amount under both DEBIT and CREDIT. The amount must appear only under the printed source column.',
      'Never decide debit/credit direction from the description. Use only the column in which the amount is printed.',
      'Preserve NSF, returned/unpaid/reversal wording exactly when readable.',
      'Do not add Opening balance, Closing balance, summary totals or cheque-image/support-page values as transaction rows when they are not Account Activity.',
      'Do not duplicate a cheque-image/support-page item that already appears in Account Activity.',
      'If a character or value is genuinely unreadable, preserve the surrounding visible text and mark only that unreadable fragment as [UNCLEAR]. Never invent a value.'
    ].join('\n');

    const response=UrlFetchApp.fetch('https://api.openai.com/v1/responses',{
      method:'post',
      contentType:'application/json',
      headers:{Authorization:'Bearer '+apiKey},
      payload:JSON.stringify({
        model:VFC_CONFIG.OPENAI_MODEL,
        reasoning:{effort:VFC_CONFIG.OPENAI_REASONING_EFFORT||'none'},
        temperature:0,
        max_output_tokens:Number(VFC_CONFIG.PDF_TEXT_MAX_OUTPUT_TOKENS||20000),
        input:[{
          role:'user',
          content:[
            {type:'input_file',file_id:openAiFileId},
            {type:'input_text',text:prompt}
          ]
        }]
      }),
      muteHttpExceptions:true
    });

    const code=response.getResponseCode(),raw=response.getContentText();
    let body={};
    try{body=JSON.parse(raw);}catch(e){}
    if(code<200||code>=300||body.error){
      const msg=body&&body.error&&body.error.message?body.error.message:raw;
      throw new Error('OpenAI PDF text extraction failed (HTTP '+code+'): '+String(msg||'unknown error'));
    }

    const text=vfcOpenAiResponseText_(body);
    if(!String(text||'').trim())throw new Error('OpenAI PDF text extraction returned empty text.');
    return String(text);
  }finally{
    if(openAiFileId){
      try{
        UrlFetchApp.fetch('https://api.openai.com/v1/files/'+encodeURIComponent(openAiFileId),{
          method:'delete',
          headers:{Authorization:'Bearer '+apiKey},
          muteHttpExceptions:true
        });
      }catch(e){}
    }
  }
}

function vfcThrottleDriveOcr_(){
  const props=PropertiesService.getScriptProperties(),now=Date.now(),
        last=Number(props.getProperty('VFC_LAST_DRIVE_OCR_MS')||0),
        minimum=Math.max(1000,Number(VFC_CONFIG.OCR_MIN_INTERVAL_MS||10000)),
        wait=Math.max(0,minimum-(now-last));
  if(wait>0)Utilities.sleep(wait);
  props.setProperty('VFC_LAST_DRIVE_OCR_MS',String(Date.now()));
}

function vfcExtractPdfTextWithDriveOcr_(sourceFile,pdfBlob){
  let lastError=null;
  const maxAttempts=Math.max(1,Number(VFC_CONFIG.OCR_RETRY_ATTEMPTS||2));
  for(let attempt=1;attempt<=maxAttempts;attempt++){
    let convertedId='';
    try{
      vfcThrottleDriveOcr_();
      const converted=Drive.Files.insert(
        {title:'OCR_'+sourceFile.getName()},
        pdfBlob,
        {convert:true,ocr:true,ocrLanguage:'en'}
      );
      convertedId=converted&&converted.id||'';
      if(!convertedId)throw new Error('Drive OCR did not create a converted document.');

      // Newly converted Google Docs can take a few seconds to become readable
      // through DocumentApp even though Drive has already returned an ID.
      let text='',openError=null;
      for(let openAttempt=1;openAttempt<=5;openAttempt++){
        try{
          const doc=DocumentApp.openById(convertedId);
          text=String(doc.getBody().getText()||'');
          if(text.trim())break;
          openError=new Error('Drive OCR returned empty text.');
        }catch(e){
          openError=e;
        }
        if(openAttempt<5)Utilities.sleep(1200*openAttempt);
      }
      if(!text.trim())throw(openError||new Error('Drive OCR returned empty text.'));
      return text;
    }catch(error){
      lastError=error;
      const message=String(error&&error.message||error),
            rateLimited=/user rate limit|rate limit|too many requests|quota.*ocr|ocr.*quota/i.test(message),
            idPropagation=/no item with the given id|could not be found|not found|permission to access|access denied/i.test(message),
            retryable=rateLimited||idPropagation||/backend error|internal error|service unavailable|temporar/i.test(message);
      if(!retryable||attempt>=maxAttempts)break;
      const wait=rateLimited
        ?Math.min(30000,Math.max(10000,Number(VFC_CONFIG.OCR_RATE_LIMIT_BACKOFF_MS||20000)))
        :idPropagation
          ?Math.min(12000,2500*attempt)
          :Math.min(15000,Number(VFC_CONFIG.OCR_DELAY_MS||5000)*attempt);
      Utilities.sleep(wait);
    }finally{
      if(convertedId){try{DriveApp.getFileById(convertedId).setTrashed(true);}catch(e){}}
    }
  }
  throw new Error('Google Drive OCR fallback failed: '+String(lastError&&lastError.message||lastError));
}

function extractTextFromPdf_(fileId){
  const sourceFile=DriveApp.getFileById(fileId),
        pdfBlob=sourceFile.getBlob().setContentType('application/pdf').setName(sourceFile.getName()),
        cacheKey=vfcPdfTextCacheKey_(pdfBlob),
        cached=vfcGetCachedOcrText_(cacheKey);
  if(cached)return cached;

  const lock=LockService.getScriptLock();
  if(!lock.tryLock(300000))throw new Error('PDF text extraction queue is busy. Please retry the upload in a moment.');

  try{
    const cachedAfterLock=vfcGetCachedOcrText_(cacheKey);
    if(cachedAfterLock)return cachedAfterLock;

    let openAiError=null;
    try{
      const text=vfcExtractPdfTextWithOpenAI_(pdfBlob,sourceFile.getName());
      vfcPutCachedOcrText_(cacheKey,text);
      return text;
    }catch(e){
      openAiError=e;
    }

    if(!VFC_CONFIG.DRIVE_OCR_FALLBACK_ENABLED){
      throw new Error('OpenAI PDF text extraction failed and Drive OCR fallback is disabled: '+String(openAiError&&openAiError.message||openAiError));
    }

    try{
      const text=vfcExtractPdfTextWithDriveOcr_(sourceFile,pdfBlob);
      vfcPutCachedOcrText_(cacheKey,text);
      return text;
    }catch(driveError){
      throw new Error(
        'PDF text extraction failed on both providers. OpenAI file input: '+
        String(openAiError&&openAiError.message||openAiError)+
        ' | Google Drive OCR fallback: '+
        String(driveError&&driveError.message||driveError)
      );
    }
  }finally{
    try{lock.releaseLock();}catch(e){}
  }
}

function runPdfIntakeSelfTests(){
  const results=[];
  function test(name,fn){try{results.push({name:name,pass:true,detail:String(fn()||'')});}catch(e){results.push({name:name,pass:false,detail:String(e&&e.message||e)});}}
  function equal(a,b,label){if(a!==b)throw new Error((label||'value')+' expected '+b+' got '+a);}

  test('PDF cache key is versioned and deterministic',function(){
    const blob=Utilities.newBlob('same pdf bytes','application/pdf','x.pdf'),
          a=vfcPdfTextCacheKey_(blob),b=vfcPdfTextCacheKey_(blob);
    equal(a,b,'cache key');
    if(a.indexOf(String(VFC_CONFIG.PDF_TEXT_CACHE_VERSION))!==0)throw new Error('cache key missing version');
    return a.substring(0,40)+'...';
  });

  test('OpenAI response parser joins output text parts',function(){
    const body={output:[{content:[{type:'output_text',text:'alpha'},{type:'output_text',text:'beta'}]}]};
    equal(vfcOpenAiResponseText_(body),'alpha\nbeta','response text');
    return'joined';
  });

  test('Drive OCR is fallback, not primary',function(){
    equal(VFC_CONFIG.PDF_TEXT_PROVIDER,'OPENAI_FILE_INPUT','provider');
    return String(VFC_CONFIG.DRIVE_OCR_FALLBACK_ENABLED);
  });

  test('Printed statement facts accept pipe-tagged Account Summary formatting',function(){
    const text=[
      'Business Account Statement',
      'July 3, 2026 to August 5, 2026',
      'Opening balance on July 3, 2026 | $13,276.30',
      'Total deposits & credits (25) | + 48,582.37',
      'Total cheques & debits (51) | - 50,706.02',
      'Closing balance on August 5, 2026 | = $11,152.65'
    ].join('\n'),f=vfcExtractPrintedStatementFacts_(text);
    equal(f.startDate,'2026-07-03','start');
    equal(f.endDate,'2026-08-05','end');
    equal(f.opening,13276.30,'opening');
    equal(f.deposits,48582.37,'deposits');
    equal(f.withdrawals,50706.02,'withdrawals');
    equal(f.closing,11152.65,'closing');
    if(!f.totalsVerified)throw new Error('pipe-tagged summary did not reconcile');
    return'pipe-tagged summary parsed';
  });

  test('Verified header fallback accepts exact visible values when primary parser misses layout',function(){
    const text=[
      'Business Account Statement',
      'July 3, 2026 to August 5, 2026',
      'Opening balance on July 3, 2026',
      'BALANCE VALUE $13,276.30',
      'Total deposits & credits (25)',
      'CREDIT VALUE + 48,582.37',
      'Total cheques & debits (51)',
      'DEBIT VALUE - 50,706.02',
      'Closing balance on August 5, 2026',
      'BALANCE VALUE $11,152.65'
    ].join('\n'),summary={
      statement_start_date:'2026-07-03',statement_end_date:'2026-08-05',
      opening_balance:13276.30,total_deposits:48582.37,total_withdrawals:50706.02,closing_balance:11152.65
    },f=vfcResolvePrintedStatementFacts_(text,summary);
    equal(f.verificationSource,'VISIBLE_HEADER_VALUES','fallback source');
    equal(f.deposits,48582.37,'deposits');
    if(!f.totalsVerified)throw new Error('verified fallback did not reconcile');
    return f.verificationSource;
  });

  test('Printed statement facts accept source-column words in summary lines',function(){
    const text=[
      'Business Account Statement',
      'July 3, 2026 to August 5, 2026',
      'Opening balance on July 3, 2026 | BALANCE $13,276.30',
      'Total deposits & credits (25) | CREDIT + 48,582.37',
      'Total cheques & debits (51) | DEBIT - 50,706.02',
      'Closing balance on August 5, 2026 | BALANCE = $11,152.65'
    ].join('\n'),f=vfcExtractPrintedStatementFacts_(text);
    equal(f.opening,13276.30,'opening');
    equal(f.deposits,48582.37,'deposits');
    equal(f.withdrawals,50706.02,'withdrawals');
    equal(f.closing,11152.65,'closing');
    if(!f.totalsVerified)throw new Error('source-column summary did not reconcile');
    return'source-column summary parsed';
  });

  test('Printed statement facts still parse legacy RBC summary formatting',function(){
    const text=[
      'March 5, 2026 to April 2, 2026',
      'Opening balance on March 5, 2026 $1,278.56',
      'Total deposits & credits (25) + 37,855.37',
      'Total cheques & debits (52) - 37,138.97',
      'Closing balance on April 2, 2026 = $1,994.96'
    ].join('\n'),f=vfcExtractPrintedStatementFacts_(text);
    equal(f.opening,1278.56,'opening');
    equal(f.deposits,37855.37,'deposits');
    equal(f.withdrawals,37138.97,'withdrawals');
    equal(f.closing,1994.96,'closing');
    if(!f.totalsVerified)throw new Error('legacy summary did not reconcile');
    return'legacy summary parsed';
  });

  const failed=results.filter(function(x){return!x.pass;});
  return{
    ok:failed.length===0,
    provider:VFC_CONFIG.PDF_TEXT_PROVIDER,
    cacheVersion:VFC_CONFIG.PDF_TEXT_CACHE_VERSION,
    total:results.length,
    passed:results.length-failed.length,
    failed:failed.length,
    results:results
  };
}

function buildSingleBankStatementPrompt_(text, companyName, fileName) {
  return [
    'You are the VFC AI Bank Statement Fact Reader. Return JSON only.',
    'Company: '+companyName,
    'File: '+fileName,
    'Return fields: document_type, bank_name, account_holder, statement_start_date, statement_end_date, opening_balance, closing_balance, total_deposits, total_withdrawals, nsf_count, negative_balance_detected, banking_transactions, summary, risks, missing_info.',
    'banking_transactions is an array: {date:"YYYY-MM-DD",description:"exact visible description",counterparty:"short counterparty",direction:"DEBIT" or "CREDIT",amount:number}.',
    'FACT EXTRACTION ONLY. Do not underwrite.',
    'Printed bank column controls direction. Deposits/Credits=CREDIT. Cheques/Debits=DEBIT. Wording never overrides the column.',
    'Extract financing/loan/PAD/MCA/advance/funding/capital transactions, loan interest, recurring PADs, explicit equipment lease or equipment finance payments, recurring equipment-rent payments, tax/government payments, insurance/premium finance and credit-card payments.',
    'Equipment examples to extract include EQUIP RENT/LSE, EQUIPMENT LEASE, LEASE PAYMENT, EQUIPMENT FINANCE, COMM EQUIP RENT/LSE, or plain EQUIPMENT RENT. Deterministic banking code will decide whether each is debt or informational.',
    'Also extract incoming credits of $5,000 or more when they could plausibly be financing. Deterministic code will classify them.',
    'Do not extract ordinary suppliers, payroll, customer receipts, utilities, fuel, phone or bank fees unless clearly financing/tax/insurance/equipment rent-or-lease.',
    'Do not duplicate cheque-image pages. If uncertain, omit the transaction.',
    'Header totals must come from the statement summary/header, not transaction summing. The program independently verifies printed totals.',
    'Use YYYY-MM-DD dates. If not a bank statement, set document_type=NOT_BANK_STATEMENT and banking_transactions=[].',
    'Document text:',String(text||'').substring(0,VFC_CONFIG.STATEMENT_TEXT_LIMIT)
  ].join('\n');
}

function summarizeSingleBankStatement_(text, companyName, fileName){return callOpenAIJson_(buildSingleBankStatementPrompt_(text,companyName,fileName));}
function vfcLockPrintedStatementFacts_(summary,text){summary=summary||{};const facts=vfcExtractPrintedStatementFacts_(text);if(facts.startDate)summary.statement_start_date=facts.startDate;if(facts.endDate)summary.statement_end_date=facts.endDate;if(facts.totalsVerified){summary.opening_balance=facts.opening;summary.closing_balance=facts.closing;summary.total_deposits=facts.deposits;summary.total_withdrawals=facts.withdrawals;}return summary;}
function vfcPrintedMoneyFromLabeledLine_(source,labelPatterns){
  const lines=String(source||'').replace(/\u00a0/g,' ').split(/\r?\n/);
  function moneyFromText_(value){
    const matches=String(value||'').match(/[+\-]?\s*\$?\s*\(?\-?\$?[0-9][0-9,]*\.\d{2}\)?/g)||[];
    if(!matches.length)return null;
    for(let i=matches.length-1;i>=0;i--){const n=vfcPrintedMoney_(matches[i]);if(n!==null)return n;}
    return null;
  }
  for(let i=0;i<lines.length;i++){
    const line=String(lines[i]||'');
    let matched=false;
    for(let j=0;j<labelPatterns.length;j++){if(labelPatterns[j].test(line)){matched=true;break;}}
    if(!matched)continue;
    let value=moneyFromText_(line);
    if(value!==null)return value;
    const next=String(lines[i+1]||'');
    if(next&&!/\b(?:Opening|Beginning|Closing|Ending)\s+balance\b|\bTotal\s+(?:deposits|credits|cheques?|debits|withdrawals)\b/i.test(next)){
      value=moneyFromText_(next);
      if(value!==null)return value;
    }
  }
  return null;
}
function vfcExtractPrintedStatementFacts_(text){
  const source=String(text||'').replace(/\u00a0/g,' '),out={startDate:'',endDate:'',opening:null,closing:null,deposits:null,withdrawals:null,totalsVerified:false};
  const monthRange=source.match(/([A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})\s+(?:to|through|[-–—])\s+([A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})/i),
        isoRange=source.match(/(\d{4}-\d{2}-\d{2})\s+(?:to|through|[-–—])\s+(\d{4}-\d{2}-\d{2})/i),range=monthRange||isoRange;
  if(range){out.startDate=vfcPrintedIsoDate_(range[1]);out.endDate=vfcPrintedIsoDate_(range[2]);}

  out.opening=vfcPrintedMoneyFromLabeledLine_(source,[/\bOpening\s+balance\b/i,/\bBeginning\s+balance\b/i]);
  out.closing=vfcPrintedMoneyFromLabeledLine_(source,[/\bClosing\s+balance\b/i,/\bEnding\s+balance\b/i]);
  out.deposits=vfcPrintedMoneyFromLabeledLine_(source,[/\bTotal\s+deposits\s*(?:&|and)\s+credits\b/i,/\bTotal\s+credits\b/i,/\bTotal\s+deposits\b/i]);
  out.withdrawals=vfcPrintedMoneyFromLabeledLine_(source,[/\bTotal\s+cheques?\s*(?:&|and)\s+debits\b/i,/\bTotal\s+withdrawals\b/i,/\bTotal\s+debits\b/i]);

  if(out.opening===null||out.closing===null||out.deposits===null||out.withdrawals===null){
    const printedDate='(?:[A-Za-z]{3,9}\\s+\\d{1,2},\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2})',
          sep='\\s*(?:[|:=]\\s*)*',
          money='([+\\-]?\\s*\\$?\\s*\\(?\\-?\\$?[\\d,]+(?:\\.\\d{2})?\\)?)';
    if(out.opening===null)out.opening=vfcPrintedMoneyAfter_(source,[new RegExp('Opening\\s+balance(?:\\s+on\\s+'+printedDate+')?'+sep+money,'i'),new RegExp('Beginning\\s+balance'+sep+money,'i')]);
    if(out.closing===null)out.closing=vfcPrintedMoneyAfter_(source,[new RegExp('Closing\\s+balance(?:\\s+on\\s+'+printedDate+')?'+sep+money,'i'),new RegExp('Ending\\s+balance'+sep+money,'i')]);
    if(out.deposits===null)out.deposits=vfcPrintedMoneyAfter_(source,[new RegExp('Total\\s+deposits\\s*(?:&|and)\\s+credits(?:\\s*\\(\\d+\\))?'+sep+money,'i'),new RegExp('Total\\s+credits(?:\\s*\\(\\d+\\))?'+sep+money,'i'),new RegExp('Total\\s+deposits(?:\\s*\\(\\d+\\))?'+sep+money,'i')]);
    if(out.withdrawals===null)out.withdrawals=vfcPrintedMoneyAfter_(source,[new RegExp('Total\\s+cheques?\\s*(?:&|and)\\s+debits(?:\\s*\\(\\d+\\))?'+sep+money,'i'),new RegExp('Total\\s+withdrawals(?:\\s*\\(\\d+\\))?'+sep+money,'i'),new RegExp('Total\\s+debits(?:\\s*\\(\\d+\\))?'+sep+money,'i')]);
  }

  if(out.deposits!==null)out.deposits=Math.abs(out.deposits);
  if(out.withdrawals!==null)out.withdrawals=Math.abs(out.withdrawals);
  if(out.opening!==null&&out.closing!==null&&out.deposits!==null&&out.withdrawals!==null){
    const diff=(out.opening+out.deposits-out.withdrawals)-out.closing;
    out.totalsVerified=Math.abs(diff)<=5;
  }
  return out;
}
function vfcPrintedLineHasAmount_(source,labelPatterns,value){
  const target=Math.abs(Number(value));
  if(!isFinite(target))return false;
  const lines=String(source||'').replace(/\u00a0/g,' ').split(/\r?\n/);
  function hasAmount_(text){
    const matches=String(text||'').match(/[+\-]?\s*\$?\s*\(?\-?\$?[0-9][0-9,]*\.\d{2}\)?/g)||[];
    return matches.some(function(m){const n=vfcPrintedMoney_(m);return n!==null&&Math.abs(Math.abs(n)-target)<=.01;});
  }
  for(let i=0;i<lines.length;i++){
    if(!labelPatterns.some(function(re){return re.test(lines[i]);}))continue;
    let block=String(lines[i]||'');
    for(let j=1;j<=3&&i+j<lines.length;j++){
      const next=String(lines[i+j]||'');
      if(j>1&&/\b(?:Opening|Beginning|Closing|Ending)\s+balance\b|\bTotal\s+(?:deposits|credits|cheques?|debits|withdrawals)\b/i.test(next))break;
      block+='\n'+next;
    }
    if(hasAmount_(block))return true;
  }
  return false;
}
function vfcPrintedDateVisible_(source,isoDate){
  const iso=String(isoDate||'').trim();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(iso))return false;
  const d=new Date(iso+'T12:00:00');
  if(isNaN(d.getTime()))return false;
  const months=['January','February','March','April','May','June','July','August','September','October','November','December'],
        short=months[d.getMonth()].slice(0,3),day=d.getDate(),year=d.getFullYear(),
        text=String(source||'');
  return text.indexOf(iso)>=0||
    new RegExp('(?:'+months[d.getMonth()]+'|'+short+')\\s+'+day+',\\s*'+year,'i').test(text);
}
function vfcSummaryMoneyNull_(v){
  if(v===null||v===undefined||String(v).trim()==='')return null;
  const n=Number(String(v).replace(/[$,()]/g,'').replace(/^\s*\+/,'').trim());
  if(!isFinite(n))return null;
  return /^\s*\(/.test(String(v))?-Math.abs(n):n;
}
function vfcVerifiedHeaderFactsFromText_(text,summary){
  summary=summary||{};
  const start=vfcPrintedIsoDate_(summary.statement_start_date||summary.statementStartDate||''),
        end=vfcPrintedIsoDate_(summary.statement_end_date||summary.statementEndDate||''),
        opening=vfcSummaryMoneyNull_(summary.opening_balance!=null?summary.opening_balance:summary.openingBalance),
        closing=vfcSummaryMoneyNull_(summary.closing_balance!=null?summary.closing_balance:summary.closingBalance),
        deposits=vfcSummaryMoneyNull_(summary.total_deposits!=null?summary.total_deposits:summary.totalDeposits),
        withdrawals=vfcSummaryMoneyNull_(summary.total_withdrawals!=null?summary.total_withdrawals:summary.totalWithdrawals);
  if(!start||!end||opening===null||closing===null||deposits===null||withdrawals===null)return null;
  if(!vfcPrintedDateVisible_(text,start)||!vfcPrintedDateVisible_(text,end))return null;
  if(!vfcPrintedLineHasAmount_(text,[/\bOpening\s+balance\b/i,/\bBeginning\s+balance\b/i],opening))return null;
  if(!vfcPrintedLineHasAmount_(text,[/\bClosing\s+balance\b/i,/\bEnding\s+balance\b/i],closing))return null;
  if(!vfcPrintedLineHasAmount_(text,[/\bTotal\s+deposits\s*(?:&|and)\s+credits\b/i,/\bTotal\s+credits\b/i,/\bTotal\s+deposits\b/i],deposits))return null;
  if(!vfcPrintedLineHasAmount_(text,[/\bTotal\s+cheques?\s*(?:&|and)\s+debits\b/i,/\bTotal\s+withdrawals\b/i,/\bTotal\s+debits\b/i],withdrawals))return null;
  const d=Math.abs((opening+Math.abs(deposits)-Math.abs(withdrawals))-closing);
  if(d>.05)return null;
  return{startDate:start,endDate:end,opening:opening,closing:closing,deposits:Math.abs(deposits),withdrawals:Math.abs(withdrawals),totalsVerified:true,verificationSource:'VISIBLE_HEADER_VALUES'};
}
function vfcResolvePrintedStatementFacts_(text,summary){
  const parsed=vfcExtractPrintedStatementFacts_(text),
        complete=parsed.startDate&&parsed.endDate&&parsed.opening!==null&&parsed.closing!==null&&parsed.deposits!==null&&parsed.withdrawals!==null,
        diff=complete?Math.abs((parsed.opening+parsed.deposits-parsed.withdrawals)-parsed.closing):Infinity;
  if(complete&&diff<=.05){parsed.totalsVerified=true;parsed.verificationSource='PRINTED_PARSER';return parsed;}
  const verified=vfcVerifiedHeaderFactsFromText_(text,summary);
  if(verified)return verified;
  parsed.verificationSource='UNVERIFIED';
  return parsed;
}
function vfcPrintedMoneyAfter_(source,patterns){for(let i=0;i<patterns.length;i++){const match=source.match(patterns[i]);if(!match||!match[1])continue;const value=vfcPrintedMoney_(match[1]);if(value!==null)return value;}return null;}
function vfcPrintedMoney_(value){const raw=String(value||'').trim();if(!raw)return null;const negative=/^\s*-/.test(raw)||/-\s*\$/.test(raw)||/^\s*\(/.test(raw),cleaned=raw.replace(/[^0-9.]/g,'');if(!cleaned)return null;const number=parseFloat(cleaned);return isFinite(number)?(negative?-number:number):null;}
function vfcPrintedIsoDate_(value){if(!value)return'';const direct=String(value).match(/^\d{4}-\d{2}-\d{2}$/);if(direct)return direct[0];const date=new Date(value);return isNaN(date.getTime())?'':Utilities.formatDate(date,Session.getScriptTimeZone(),'yyyy-MM-dd');}

function summarizeBatch_(items, companyName, detectedPeriod) {
  const rows=(items||[]).map(function(item){return item&&item.summary?item.summary:{};}),
        totalDeposits=rows.reduce(function(sum,row){return sum+Math.max(0,toNumber_(row.total_deposits));},0),
        totalWithdrawals=rows.reduce(function(sum,row){return sum+Math.max(0,toNumber_(row.total_withdrawals));},0),
        nsfCount=rows.reduce(function(sum,row){return sum+Math.max(0,toNumber_(row.nsf_count));},0),
        negativeCount=rows.filter(function(row){return truthyFlag_(row.negative_balance_detected);}).length,
        txCount=rows.reduce(function(sum,row){return sum+(Array.isArray(row.banking_transactions)?row.banking_transactions.length:0);},0),
        missing=rows.map(function(row,index){const value=String(row.missing_info||'').trim();return value?('Statement '+(index+1)+': '+value):'';}).filter(Boolean);
  return{
    combined_summary:String(companyName||'')+' | '+String(detectedPeriod||'')+' | '+rows.length+' statement(s) parsed deterministically.',
    key_findings:'Printed deposits CAD '+round2_(totalDeposits)+'; printed withdrawals CAD '+round2_(totalWithdrawals)+'; transactions captured: '+txCount+'; NSF count: '+nsfCount+'; statements with negative-balance evidence: '+negativeCount+'.',
    risks:'',
    missing_info:missing.join(' | ')
  };
}
function vfcBankStatementJsonFormat_(){
  const nullableNumber={type:['number','null']},nullableInteger={type:['integer','null']},nullableBoolean={type:['boolean','null']};
  return{
    type:'json_schema',
    name:'vfc_bank_statement_facts',
    strict:true,
    schema:{
      type:'object',
      additionalProperties:false,
      properties:{
        document_type:{type:'string',enum:['BANK_STATEMENT','NOT_BANK_STATEMENT']},
        bank_name:{type:'string'},
        account_holder:{type:'string'},
        account_number:{type:'string'},
        statement_start_date:{type:'string'},
        statement_end_date:{type:'string'},
        opening_balance:nullableNumber,
        closing_balance:nullableNumber,
        total_deposits:nullableNumber,
        total_withdrawals:nullableNumber,
        nsf_count:nullableInteger,
        negative_balance_detected:nullableBoolean,
        banking_transactions:{
          type:'array',
          items:{
            type:'object',
            additionalProperties:false,
            properties:{
              date:{type:'string'},
              description:{type:'string'},
              counterparty:{type:'string'},
              direction:{type:'string',enum:['DEBIT','CREDIT']},
              amount:{type:'number'},
              source_column:{type:'string',enum:['DEBIT','CREDIT']},
              source_row:{type:'string'}
            },
            required:['date','description','counterparty','direction','amount','source_column','source_row']
          }
        },
        summary:{type:'string'},
        risks:{type:'string'},
        missing_info:{type:'string'}
      },
      required:['document_type','bank_name','account_holder','account_number','statement_start_date','statement_end_date','opening_balance','closing_balance','total_deposits','total_withdrawals','nsf_count','negative_balance_detected','banking_transactions','summary','risks','missing_info']
    }
  };
}

function vfcOpenAIJsonRequest_(apiKey,prompt,maxOutputTokens,statementSchema){
  return{
    url:'https://api.openai.com/v1/responses',
    method:'post',
    contentType:'application/json',
    headers:{Authorization:'Bearer '+apiKey},
    payload:JSON.stringify({
      model:VFC_CONFIG.OPENAI_MODEL,
      reasoning:{effort:VFC_CONFIG.OPENAI_REASONING_EFFORT||'none'},
      max_output_tokens:Number(maxOutputTokens||VFC_CONFIG.BANK_JSON_MAX_OUTPUT_TOKENS||30000),
      input:prompt,
      text:{format:statementSchema?vfcBankStatementJsonFormat_():{type:'json_object'}}
    }),
    muteHttpExceptions:true
  };
}

function vfcRetryableJsonError_(error){
  return /non-JSON output|response text not found|response was incomplete|failed with status|temporar|timeout/i.test(String(error&&error.message||error));
}

function vfcFetchOpenAIJson_(request){
  const params=Object.assign({},request),url=params.url;
  delete params.url;
  return UrlFetchApp.fetch(url,params);
}

function callOpenAIJsonBatch_(prompts){
  if(!Array.isArray(prompts)||!prompts.length)return[];
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');
  const primaryTokens=Number(VFC_CONFIG.BANK_JSON_MAX_OUTPUT_TOKENS||30000),
        retryTokens=Math.max(primaryTokens,Number(VFC_CONFIG.BANK_JSON_RETRY_MAX_OUTPUT_TOKENS||50000)),
        requests=prompts.map(function(prompt){return vfcOpenAIJsonRequest_(apiKey,prompt,primaryTokens,true);}),
        responses=UrlFetchApp.fetchAll(requests);

  return responses.map(function(response,index){
    const label='statement '+(index+1);
    try{
      return parseOpenAIJsonResponse_(response,label);
    }catch(firstError){
      if(!vfcRetryableJsonError_(firstError))throw firstError;
      console.warn(label+' structured-output retry after: '+String(firstError&&firstError.message||firstError));
      const retry=vfcFetchOpenAIJson_(vfcOpenAIJsonRequest_(apiKey,prompts[index],retryTokens,true));
      return parseOpenAIJsonResponse_(retry,label+' retry');
    }
  });
}

function callOpenAIJson_(prompt){
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');
  const request=vfcOpenAIJsonRequest_(apiKey,prompt,12000,false),
        response=vfcFetchOpenAIJson_(request);
  return parseOpenAIJsonResponse_(response,'OpenAI');
}

function parseOpenAIJsonResponse_(response,label){
  const name=label||'OpenAI';
  const code=response&&response.getResponseCode?response.getResponseCode():200;
  const raw=response&&response.getContentText?response.getContentText():String(response||'');
  let body;

  try{
    body=JSON.parse(raw);
  }catch(e){
    console.error(name+' invalid API JSON (HTTP '+code+'): '+String(raw).slice(0,2000));
    throw new Error(name+' returned invalid JSON (HTTP '+code+').');
  }

  if(body&&body.error){
    const msg=body.error.message||body.error.code||JSON.stringify(body.error);
    throw new Error(name+': '+msg);
  }
  if(code<200||code>=300){
    console.error(name+' HTTP '+code+': '+String(raw).slice(0,2000));
    throw new Error(name+' failed with HTTP '+code+'.');
  }

  const status=String(body&&body.status||'').toLowerCase();
  if(status==='incomplete'){
    const reason=body&&body.incomplete_details&&body.incomplete_details.reason?body.incomplete_details.reason:'unknown reason';
    console.warn(name+' incomplete response: '+String(raw).slice(0,3000));
    throw new Error(name+' response was incomplete ('+reason+').');
  }
  if(status&&status!=='completed'){
    console.warn(name+' response status '+status+': '+String(raw).slice(0,3000));
    throw new Error(name+' failed with status '+status+'.');
  }

  // Responses API may place usable text in output_text or in any output[].content[] item.
  const candidates=[],refusals=[];
  if(typeof body.output_text==='string'&&body.output_text.trim())candidates.push(body.output_text);

  if(Array.isArray(body.output)){
    body.output.forEach(function(item){
      if(!item)return;
      if(typeof item.text==='string'&&item.text.trim())candidates.push(item.text);
      if(Array.isArray(item.content)){
        item.content.forEach(function(part){
          if(!part)return;
          if(typeof part.text==='string'&&part.text.trim())candidates.push(part.text);
          if(typeof part.output_text==='string'&&part.output_text.trim())candidates.push(part.output_text);
          if(typeof part.refusal==='string'&&part.refusal.trim())refusals.push(part.refusal);
        });
      }
    });
  }

  if(refusals.length&&!candidates.length){
    throw new Error(name+' was refused: '+refusals.join(' ').slice(0,500));
  }
  if(!candidates.length){
    console.error(name+' response text not found: '+String(raw).slice(0,3000));
    throw new Error(name+' response text not found.');
  }

  for(let i=0;i<candidates.length;i++){
    const parsed=parseJsonCandidate_(candidates[i]);
    if(parsed!==null)return parsed;
  }

  console.error(name+' non-JSON model output: '+candidates.join('\n---\n').slice(0,4000));
  throw new Error(name+' returned non-JSON output.');
}

function parseJsonCandidate_(value){
  let text=String(value||'').trim();
  if(!text)return null;

  // Tolerate accidental markdown fences even though JSON mode requests raw JSON.
  text=text.replace(/^\`\`\`(?:json)?\s*/i,'').replace(/\s*\`\`\`$/,'').trim();

  try{return JSON.parse(text);}catch(e){}

  // Tolerate a short explanatory prefix/suffix by extracting the outer JSON object/array.
  const objStart=text.indexOf('{'),objEnd=text.lastIndexOf('}');
  if(objStart>=0&&objEnd>objStart){
    try{return JSON.parse(text.slice(objStart,objEnd+1));}catch(e){}
  }

  const arrStart=text.indexOf('['),arrEnd=text.lastIndexOf(']');
  if(arrStart>=0&&arrEnd>arrStart){
    try{return JSON.parse(text.slice(arrStart,arrEnd+1));}catch(e){}
  }

  return null;
}
function getLatestBatchSummary_(companyName,period){const rows=getSheetObjects_('Batch Summaries').filter(function(row){return sameText_(row.companyName,companyName)&&(!period||sameText_(row.detectedPeriod,period));});return rows.length?rows[rows.length-1]:null;}
function getSheetObjects_(sheetName){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)return[];const values=sheet.getDataRange().getValues();if(values.length<2)return[];const headers=values[0].map(normalizeHeader_);return values.slice(1).filter(function(row){return row.some(function(cell){return String(cell).trim()!=='';});}).map(function(row){const obj={};headers.forEach(function(header,index){obj[header]=row[index];});return obj;});}
function ensureSheetSchema_(sheetName,headers){const ss=SpreadsheetApp.getActiveSpreadsheet();let sheet=ss.getSheetByName(sheetName);if(!sheet)sheet=ss.insertSheet(sheetName);if(sheet.getLastRow()===0){sheet.appendRow(headers);return;}const current=sheet.getRange(1,1,1,Math.max(sheet.getLastColumn(),1)).getValues()[0].map(function(v){return String(v).trim();});headers.forEach(function(header){if(current.indexOf(header)===-1){current.push(header);sheet.getRange(1,current.length).setValue(header);}});}
function appendRow_(sheetName,row){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)throw new Error('Missing sheet: '+sheetName+'.');sheet.appendRow(row.map(cleanCell_));}
function appendRows_(sheetName,rows){if(!rows||!rows.length)return;const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)throw new Error('Missing sheet: '+sheetName+'.');const clean=rows.map(function(row){return row.map(cleanCell_);});sheet.getRange(sheet.getLastRow()+1,1,clean.length,clean[0].length).setValues(clean);}
function cleanCell_(value){if(value===null||value===undefined)return'';if(Object.prototype.toString.call(value)==='[object Date]')return value;if(Array.isArray(value))return value.map(cleanCell_).filter(Boolean).join('\n');if(typeof value==='object')return Object.keys(value).map(function(key){return key+': '+cleanCell_(value[key]);}).join('\n');return String(value);}
function getOrCreateCompany_(companyName){
  const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Companies'),
        values=sheet.getDataRange().getValues();
  for(let i=1;i<values.length;i++){
    if(!sameText_(values[i][1],companyName))continue;
    const companyId=values[i][0]||Utilities.getUuid(),storedName=values[i][1]||companyName,storedFolderId=String(values[i][2]||'').trim();
    if(storedFolderId){
      try{
        const existingFolder=DriveApp.getFolderById(storedFolderId);
        existingFolder.getName(); // force an access check now, not later in BankRouter
        return{companyId:companyId,companyName:storedName,folderId:existingFolder.getId(),folderLink:existingFolder.getUrl()};
      }catch(e){
        console.warn('Repairing inaccessible company folder for '+storedName+': '+String(e&&e.message||e));
      }
    }
    const repairedFolder=getOrCreateSubFolder_(getOrCreateRootFolder_(),cleanFolderName_(storedName));
    sheet.getRange(i+1,1,1,4).setValues([[companyId,storedName,repairedFolder.getId(),repairedFolder.getUrl()]]);
    return{companyId:companyId,companyName:storedName,folderId:repairedFolder.getId(),folderLink:repairedFolder.getUrl()};
  }
  const folder=getOrCreateSubFolder_(getOrCreateRootFolder_(),cleanFolderName_(companyName)),companyId=Utilities.getUuid();
  sheet.appendRow([companyId,companyName,folder.getId(),folder.getUrl(),new Date()]);
  return{companyId:companyId,companyName:companyName,folderId:folder.getId(),folderLink:folder.getUrl()};
}
function seedDefaultLenders_(){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Lenders'),existing=getSheetObjects_('Lenders').map(function(row){return String(row.lenderName||'').toLowerCase();});['Journey Capital','Merchant Growth','iCapital Financing','Canacap Funding'].forEach(function(name){if(existing.indexOf(name.toLowerCase())===-1)sheet.appendRow([Utilities.getUuid(),name,'Merchant Cash Advance','','Active',new Date()]);});}
function getOrCreateRootFolder_(){const folders=DriveApp.getFoldersByName(VFC_CONFIG.ROOT_FOLDER_NAME);return folders.hasNext()?folders.next():DriveApp.createFolder(VFC_CONFIG.ROOT_FOLDER_NAME);}
function getOrCreateSubFolder_(parent,name){const cleanName=cleanFolderName_(name),folders=parent.getFoldersByName(cleanName);return folders.hasNext()?folders.next():parent.createFolder(cleanName);}
function buildDetectedPeriod_(startDates,endDates){const all=(startDates||[]).concat(endDates||[]).filter(Boolean).sort(function(a,b){return a.getTime()-b.getTime();});if(!all.length)return{label:'Period Not Detected',earliest:'',latest:''};return{label:formatMonthYear_(all[0])+' to '+formatMonthYear_(all[all.length-1]),earliest:formatDate_(all[0]),latest:formatDate_(all[all.length-1])};}
function estimateMonthsCovered_(starts,ends,fallback){if(starts.length&&ends.length){const earliest=new Date(Math.min.apply(null,starts.map(function(d){return d.getTime();}))),latest=new Date(Math.max.apply(null,ends.map(function(d){return d.getTime();}))),days=Math.max(1,(latest-earliest)/(1000*60*60*24)+1);return Math.max(1,Math.round(days/30.4375));}return Math.max(1,fallback||1);}
function parseDateSafe_(value){if(!value)return null;const date=new Date(value);return isNaN(date.getTime())?null:date;}
function formatMonthYear_(date){return Utilities.formatDate(date,Session.getScriptTimeZone(),'MMM yyyy');}
function formatDate_(date){return Utilities.formatDate(date,Session.getScriptTimeZone(),'yyyy-MM-dd');}
function cleanFolderName_(name){return String(name||'Unknown').replace(/[\\/:*?"<>|]/g,'-').trim();}
function normalizeHeader_(header){return String(header||'').trim().replace(/[^a-zA-Z0-9]+(.)/g,function(_,chr){return chr.toUpperCase();}).replace(/^[A-Z]/,function(c){return c.toLowerCase();});}
function normalizeKey_(company,period){return String(company||'').trim().toLowerCase()+'|'+String(period||'').trim().toLowerCase();}
function sameText_(a,b){return String(a||'').trim().toLowerCase()===String(b||'').trim().toLowerCase();}
function unique_(items){const seen={};return items.filter(function(item){const key=String(item).trim().toLowerCase();if(!key||seen[key])return false;seen[key]=true;return true;});}
function normalizeDecision_(value){const text=String(value||'').trim().toLowerCase();if(text.indexOf('approv')>=0)return'Approved';if(text.indexOf('declin')>=0)return'Declined';if(text.indexOf('condition')>=0)return'Conditional';return value||'';}
function toNumber_(value){if(typeof value==='number')return isFinite(value)?value:0;const cleaned=String(value||'').replace(/[^0-9.\-]/g,''),number=parseFloat(cleaned);return isFinite(number)?number:0;}
function truthyFlag_(value){return /yes|true|detected|negative|1/i.test(String(value||''));}
function hasMeaningfulMca_(value){const text=String(cleanCell_(value)||'').trim();return!!text&&!/^(no|none|not detected|false|0)$/i.test(text);}
function clamp_(value,min,max){return Math.max(min,Math.min(max,value));}
function round2_(value){return Math.round((Number(value)||0)*100)/100;}
function median_(values){if(!values.length)return'';const middle=Math.floor(values.length/2);return values.length%2?values[middle]:Math.round((values[middle-1]+values[middle])/2*100)/100;}
function numericSimilarity_(a,b,floorScale){a=toNumber_(a);b=toNumber_(b);const scale=Math.max(Math.abs(a),Math.abs(b),floorScale||1);return clamp_(1-Math.abs(a-b)/scale,0,1);}+round2_(totalDeposits)+
      '; printed withdrawals: 
function vfcBankStatementJsonFormat_(){
  const nullableNumber={type:['number','null']},nullableInteger={type:['integer','null']},nullableBoolean={type:['boolean','null']};
  return{
    type:'json_schema',
    name:'vfc_bank_statement_facts',
    strict:true,
    schema:{
      type:'object',
      additionalProperties:false,
      properties:{
        document_type:{type:'string',enum:['BANK_STATEMENT','NOT_BANK_STATEMENT']},
        bank_name:{type:'string'},
        account_holder:{type:'string'},
        account_number:{type:'string'},
        statement_start_date:{type:'string'},
        statement_end_date:{type:'string'},
        opening_balance:nullableNumber,
        closing_balance:nullableNumber,
        total_deposits:nullableNumber,
        total_withdrawals:nullableNumber,
        nsf_count:nullableInteger,
        negative_balance_detected:nullableBoolean,
        banking_transactions:{
          type:'array',
          items:{
            type:'object',
            additionalProperties:false,
            properties:{
              date:{type:'string'},
              description:{type:'string'},
              counterparty:{type:'string'},
              direction:{type:'string',enum:['DEBIT','CREDIT']},
              amount:{type:'number'},
              source_column:{type:'string',enum:['DEBIT','CREDIT']},
              source_row:{type:'string'}
            },
            required:['date','description','counterparty','direction','amount','source_column','source_row']
          }
        },
        summary:{type:'string'},
        risks:{type:'string'},
        missing_info:{type:'string'}
      },
      required:['document_type','bank_name','account_holder','account_number','statement_start_date','statement_end_date','opening_balance','closing_balance','total_deposits','total_withdrawals','nsf_count','negative_balance_detected','banking_transactions','summary','risks','missing_info']
    }
  };
}

function vfcOpenAIJsonRequest_(apiKey,prompt,maxOutputTokens,statementSchema){
  return{
    url:'https://api.openai.com/v1/responses',
    method:'post',
    contentType:'application/json',
    headers:{Authorization:'Bearer '+apiKey},
    payload:JSON.stringify({
      model:VFC_CONFIG.OPENAI_MODEL,
      reasoning:{effort:VFC_CONFIG.OPENAI_REASONING_EFFORT||'none'},
      max_output_tokens:Number(maxOutputTokens||VFC_CONFIG.BANK_JSON_MAX_OUTPUT_TOKENS||30000),
      input:prompt,
      text:{format:statementSchema?vfcBankStatementJsonFormat_():{type:'json_object'}}
    }),
    muteHttpExceptions:true
  };
}

function vfcRetryableJsonError_(error){
  return /non-JSON output|response text not found|response was incomplete|failed with status|temporar|timeout/i.test(String(error&&error.message||error));
}

function vfcFetchOpenAIJson_(request){
  const params=Object.assign({},request),url=params.url;
  delete params.url;
  return UrlFetchApp.fetch(url,params);
}

function callOpenAIJsonBatch_(prompts){
  if(!Array.isArray(prompts)||!prompts.length)return[];
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');
  const primaryTokens=Number(VFC_CONFIG.BANK_JSON_MAX_OUTPUT_TOKENS||30000),
        retryTokens=Math.max(primaryTokens,Number(VFC_CONFIG.BANK_JSON_RETRY_MAX_OUTPUT_TOKENS||50000)),
        requests=prompts.map(function(prompt){return vfcOpenAIJsonRequest_(apiKey,prompt,primaryTokens,true);}),
        responses=UrlFetchApp.fetchAll(requests);

  return responses.map(function(response,index){
    const label='statement '+(index+1);
    try{
      return parseOpenAIJsonResponse_(response,label);
    }catch(firstError){
      if(!vfcRetryableJsonError_(firstError))throw firstError;
      console.warn(label+' structured-output retry after: '+String(firstError&&firstError.message||firstError));
      const retry=vfcFetchOpenAIJson_(vfcOpenAIJsonRequest_(apiKey,prompts[index],retryTokens,true));
      return parseOpenAIJsonResponse_(retry,label+' retry');
    }
  });
}

function callOpenAIJson_(prompt){
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');
  const request=vfcOpenAIJsonRequest_(apiKey,prompt,12000,false),
        response=vfcFetchOpenAIJson_(request);
  return parseOpenAIJsonResponse_(response,'OpenAI');
}

function parseOpenAIJsonResponse_(response,label){
  const name=label||'OpenAI';
  const code=response&&response.getResponseCode?response.getResponseCode():200;
  const raw=response&&response.getContentText?response.getContentText():String(response||'');
  let body;

  try{
    body=JSON.parse(raw);
  }catch(e){
    console.error(name+' invalid API JSON (HTTP '+code+'): '+String(raw).slice(0,2000));
    throw new Error(name+' returned invalid JSON (HTTP '+code+').');
  }

  if(body&&body.error){
    const msg=body.error.message||body.error.code||JSON.stringify(body.error);
    throw new Error(name+': '+msg);
  }
  if(code<200||code>=300){
    console.error(name+' HTTP '+code+': '+String(raw).slice(0,2000));
    throw new Error(name+' failed with HTTP '+code+'.');
  }

  const status=String(body&&body.status||'').toLowerCase();
  if(status==='incomplete'){
    const reason=body&&body.incomplete_details&&body.incomplete_details.reason?body.incomplete_details.reason:'unknown reason';
    console.warn(name+' incomplete response: '+String(raw).slice(0,3000));
    throw new Error(name+' response was incomplete ('+reason+').');
  }
  if(status&&status!=='completed'){
    console.warn(name+' response status '+status+': '+String(raw).slice(0,3000));
    throw new Error(name+' failed with status '+status+'.');
  }

  // Responses API may place usable text in output_text or in any output[].content[] item.
  const candidates=[],refusals=[];
  if(typeof body.output_text==='string'&&body.output_text.trim())candidates.push(body.output_text);

  if(Array.isArray(body.output)){
    body.output.forEach(function(item){
      if(!item)return;
      if(typeof item.text==='string'&&item.text.trim())candidates.push(item.text);
      if(Array.isArray(item.content)){
        item.content.forEach(function(part){
          if(!part)return;
          if(typeof part.text==='string'&&part.text.trim())candidates.push(part.text);
          if(typeof part.output_text==='string'&&part.output_text.trim())candidates.push(part.output_text);
          if(typeof part.refusal==='string'&&part.refusal.trim())refusals.push(part.refusal);
        });
      }
    });
  }

  if(refusals.length&&!candidates.length){
    throw new Error(name+' was refused: '+refusals.join(' ').slice(0,500));
  }
  if(!candidates.length){
    console.error(name+' response text not found: '+String(raw).slice(0,3000));
    throw new Error(name+' response text not found.');
  }

  for(let i=0;i<candidates.length;i++){
    const parsed=parseJsonCandidate_(candidates[i]);
    if(parsed!==null)return parsed;
  }

  console.error(name+' non-JSON model output: '+candidates.join('\n---\n').slice(0,4000));
  throw new Error(name+' returned non-JSON output.');
}

function parseJsonCandidate_(value){
  let text=String(value||'').trim();
  if(!text)return null;

  // Tolerate accidental markdown fences even though JSON mode requests raw JSON.
  text=text.replace(/^\`\`\`(?:json)?\s*/i,'').replace(/\s*\`\`\`$/,'').trim();

  try{return JSON.parse(text);}catch(e){}

  // Tolerate a short explanatory prefix/suffix by extracting the outer JSON object/array.
  const objStart=text.indexOf('{'),objEnd=text.lastIndexOf('}');
  if(objStart>=0&&objEnd>objStart){
    try{return JSON.parse(text.slice(objStart,objEnd+1));}catch(e){}
  }

  const arrStart=text.indexOf('['),arrEnd=text.lastIndexOf(']');
  if(arrStart>=0&&arrEnd>arrStart){
    try{return JSON.parse(text.slice(arrStart,arrEnd+1));}catch(e){}
  }

  return null;
}
function getLatestBatchSummary_(companyName,period){const rows=getSheetObjects_('Batch Summaries').filter(function(row){return sameText_(row.companyName,companyName)&&(!period||sameText_(row.detectedPeriod,period));});return rows.length?rows[rows.length-1]:null;}
function getSheetObjects_(sheetName){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)return[];const values=sheet.getDataRange().getValues();if(values.length<2)return[];const headers=values[0].map(normalizeHeader_);return values.slice(1).filter(function(row){return row.some(function(cell){return String(cell).trim()!=='';});}).map(function(row){const obj={};headers.forEach(function(header,index){obj[header]=row[index];});return obj;});}
function ensureSheetSchema_(sheetName,headers){const ss=SpreadsheetApp.getActiveSpreadsheet();let sheet=ss.getSheetByName(sheetName);if(!sheet)sheet=ss.insertSheet(sheetName);if(sheet.getLastRow()===0){sheet.appendRow(headers);return;}const current=sheet.getRange(1,1,1,Math.max(sheet.getLastColumn(),1)).getValues()[0].map(function(v){return String(v).trim();});headers.forEach(function(header){if(current.indexOf(header)===-1){current.push(header);sheet.getRange(1,current.length).setValue(header);}});}
function appendRow_(sheetName,row){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)throw new Error('Missing sheet: '+sheetName+'.');sheet.appendRow(row.map(cleanCell_));}
function appendRows_(sheetName,rows){if(!rows||!rows.length)return;const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)throw new Error('Missing sheet: '+sheetName+'.');const clean=rows.map(function(row){return row.map(cleanCell_);});sheet.getRange(sheet.getLastRow()+1,1,clean.length,clean[0].length).setValues(clean);}
function cleanCell_(value){if(value===null||value===undefined)return'';if(Object.prototype.toString.call(value)==='[object Date]')return value;if(Array.isArray(value))return value.map(cleanCell_).filter(Boolean).join('\n');if(typeof value==='object')return Object.keys(value).map(function(key){return key+': '+cleanCell_(value[key]);}).join('\n');return String(value);}
function getOrCreateCompany_(companyName){
  const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Companies'),
        values=sheet.getDataRange().getValues();
  for(let i=1;i<values.length;i++){
    if(!sameText_(values[i][1],companyName))continue;
    const companyId=values[i][0]||Utilities.getUuid(),storedName=values[i][1]||companyName,storedFolderId=String(values[i][2]||'').trim();
    if(storedFolderId){
      try{
        const existingFolder=DriveApp.getFolderById(storedFolderId);
        existingFolder.getName(); // force an access check now, not later in BankRouter
        return{companyId:companyId,companyName:storedName,folderId:existingFolder.getId(),folderLink:existingFolder.getUrl()};
      }catch(e){
        console.warn('Repairing inaccessible company folder for '+storedName+': '+String(e&&e.message||e));
      }
    }
    const repairedFolder=getOrCreateSubFolder_(getOrCreateRootFolder_(),cleanFolderName_(storedName));
    sheet.getRange(i+1,1,1,4).setValues([[companyId,storedName,repairedFolder.getId(),repairedFolder.getUrl()]]);
    return{companyId:companyId,companyName:storedName,folderId:repairedFolder.getId(),folderLink:repairedFolder.getUrl()};
  }
  const folder=getOrCreateSubFolder_(getOrCreateRootFolder_(),cleanFolderName_(companyName)),companyId=Utilities.getUuid();
  sheet.appendRow([companyId,companyName,folder.getId(),folder.getUrl(),new Date()]);
  return{companyId:companyId,companyName:companyName,folderId:folder.getId(),folderLink:folder.getUrl()};
}
function seedDefaultLenders_(){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Lenders'),existing=getSheetObjects_('Lenders').map(function(row){return String(row.lenderName||'').toLowerCase();});['Journey Capital','Merchant Growth','iCapital Financing','Canacap Funding'].forEach(function(name){if(existing.indexOf(name.toLowerCase())===-1)sheet.appendRow([Utilities.getUuid(),name,'Merchant Cash Advance','','Active',new Date()]);});}
function getOrCreateRootFolder_(){const folders=DriveApp.getFoldersByName(VFC_CONFIG.ROOT_FOLDER_NAME);return folders.hasNext()?folders.next():DriveApp.createFolder(VFC_CONFIG.ROOT_FOLDER_NAME);}
function getOrCreateSubFolder_(parent,name){const cleanName=cleanFolderName_(name),folders=parent.getFoldersByName(cleanName);return folders.hasNext()?folders.next():parent.createFolder(cleanName);}
function buildDetectedPeriod_(startDates,endDates){const all=(startDates||[]).concat(endDates||[]).filter(Boolean).sort(function(a,b){return a.getTime()-b.getTime();});if(!all.length)return{label:'Period Not Detected',earliest:'',latest:''};return{label:formatMonthYear_(all[0])+' to '+formatMonthYear_(all[all.length-1]),earliest:formatDate_(all[0]),latest:formatDate_(all[all.length-1])};}
function estimateMonthsCovered_(starts,ends,fallback){if(starts.length&&ends.length){const earliest=new Date(Math.min.apply(null,starts.map(function(d){return d.getTime();}))),latest=new Date(Math.max.apply(null,ends.map(function(d){return d.getTime();}))),days=Math.max(1,(latest-earliest)/(1000*60*60*24)+1);return Math.max(1,Math.round(days/30.4375));}return Math.max(1,fallback||1);}
function parseDateSafe_(value){if(!value)return null;const date=new Date(value);return isNaN(date.getTime())?null:date;}
function formatMonthYear_(date){return Utilities.formatDate(date,Session.getScriptTimeZone(),'MMM yyyy');}
function formatDate_(date){return Utilities.formatDate(date,Session.getScriptTimeZone(),'yyyy-MM-dd');}
function cleanFolderName_(name){return String(name||'Unknown').replace(/[\\/:*?"<>|]/g,'-').trim();}
function normalizeHeader_(header){return String(header||'').trim().replace(/[^a-zA-Z0-9]+(.)/g,function(_,chr){return chr.toUpperCase();}).replace(/^[A-Z]/,function(c){return c.toLowerCase();});}
function normalizeKey_(company,period){return String(company||'').trim().toLowerCase()+'|'+String(period||'').trim().toLowerCase();}
function sameText_(a,b){return String(a||'').trim().toLowerCase()===String(b||'').trim().toLowerCase();}
function unique_(items){const seen={};return items.filter(function(item){const key=String(item).trim().toLowerCase();if(!key||seen[key])return false;seen[key]=true;return true;});}
function normalizeDecision_(value){const text=String(value||'').trim().toLowerCase();if(text.indexOf('approv')>=0)return'Approved';if(text.indexOf('declin')>=0)return'Declined';if(text.indexOf('condition')>=0)return'Conditional';return value||'';}
function toNumber_(value){if(typeof value==='number')return isFinite(value)?value:0;const cleaned=String(value||'').replace(/[^0-9.\-]/g,''),number=parseFloat(cleaned);return isFinite(number)?number:0;}
function truthyFlag_(value){return /yes|true|detected|negative|1/i.test(String(value||''));}
function hasMeaningfulMca_(value){const text=String(cleanCell_(value)||'').trim();return!!text&&!/^(no|none|not detected|false|0)$/i.test(text);}
function clamp_(value,min,max){return Math.max(min,Math.min(max,value));}
function round2_(value){return Math.round((Number(value)||0)*100)/100;}
function median_(values){if(!values.length)return'';const middle=Math.floor(values.length/2);return values.length%2?values[middle]:Math.round((values[middle-1]+values[middle])/2*100)/100;}
function numericSimilarity_(a,b,floorScale){a=toNumber_(a);b=toNumber_(b);const scale=Math.max(Math.abs(a),Math.abs(b),floorScale||1);return clamp_(1-Math.abs(a-b)/scale,0,1);}+round2_(totalWithdrawals)+
      '; transactions captured: '+txCount+
      '; NSF count: '+nsfCount+
      '; statements with negative-balance evidence: '+negativeCount+'.',
    risks:'',
    missing_info:missing.join(' | ')
  };
}
function vfcBankStatementJsonFormat_(){
  const nullableNumber={type:['number','null']},nullableInteger={type:['integer','null']},nullableBoolean={type:['boolean','null']};
  return{
    type:'json_schema',
    name:'vfc_bank_statement_facts',
    strict:true,
    schema:{
      type:'object',
      additionalProperties:false,
      properties:{
        document_type:{type:'string',enum:['BANK_STATEMENT','NOT_BANK_STATEMENT']},
        bank_name:{type:'string'},
        account_holder:{type:'string'},
        account_number:{type:'string'},
        statement_start_date:{type:'string'},
        statement_end_date:{type:'string'},
        opening_balance:nullableNumber,
        closing_balance:nullableNumber,
        total_deposits:nullableNumber,
        total_withdrawals:nullableNumber,
        nsf_count:nullableInteger,
        negative_balance_detected:nullableBoolean,
        banking_transactions:{
          type:'array',
          items:{
            type:'object',
            additionalProperties:false,
            properties:{
              date:{type:'string'},
              description:{type:'string'},
              counterparty:{type:'string'},
              direction:{type:'string',enum:['DEBIT','CREDIT']},
              amount:{type:'number'},
              source_column:{type:'string',enum:['DEBIT','CREDIT']},
              source_row:{type:'string'}
            },
            required:['date','description','counterparty','direction','amount','source_column','source_row']
          }
        },
        summary:{type:'string'},
        risks:{type:'string'},
        missing_info:{type:'string'}
      },
      required:['document_type','bank_name','account_holder','account_number','statement_start_date','statement_end_date','opening_balance','closing_balance','total_deposits','total_withdrawals','nsf_count','negative_balance_detected','banking_transactions','summary','risks','missing_info']
    }
  };
}

function vfcOpenAIJsonRequest_(apiKey,prompt,maxOutputTokens,statementSchema){
  return{
    url:'https://api.openai.com/v1/responses',
    method:'post',
    contentType:'application/json',
    headers:{Authorization:'Bearer '+apiKey},
    payload:JSON.stringify({
      model:VFC_CONFIG.OPENAI_MODEL,
      reasoning:{effort:VFC_CONFIG.OPENAI_REASONING_EFFORT||'none'},
      max_output_tokens:Number(maxOutputTokens||VFC_CONFIG.BANK_JSON_MAX_OUTPUT_TOKENS||30000),
      input:prompt,
      text:{format:statementSchema?vfcBankStatementJsonFormat_():{type:'json_object'}}
    }),
    muteHttpExceptions:true
  };
}

function vfcRetryableJsonError_(error){
  return /non-JSON output|response text not found|response was incomplete|failed with status|temporar|timeout/i.test(String(error&&error.message||error));
}

function vfcFetchOpenAIJson_(request){
  const params=Object.assign({},request),url=params.url;
  delete params.url;
  return UrlFetchApp.fetch(url,params);
}

function callOpenAIJsonBatch_(prompts){
  if(!Array.isArray(prompts)||!prompts.length)return[];
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');
  const primaryTokens=Number(VFC_CONFIG.BANK_JSON_MAX_OUTPUT_TOKENS||30000),
        retryTokens=Math.max(primaryTokens,Number(VFC_CONFIG.BANK_JSON_RETRY_MAX_OUTPUT_TOKENS||50000)),
        requests=prompts.map(function(prompt){return vfcOpenAIJsonRequest_(apiKey,prompt,primaryTokens,true);}),
        responses=UrlFetchApp.fetchAll(requests);

  return responses.map(function(response,index){
    const label='statement '+(index+1);
    try{
      return parseOpenAIJsonResponse_(response,label);
    }catch(firstError){
      if(!vfcRetryableJsonError_(firstError))throw firstError;
      console.warn(label+' structured-output retry after: '+String(firstError&&firstError.message||firstError));
      const retry=vfcFetchOpenAIJson_(vfcOpenAIJsonRequest_(apiKey,prompts[index],retryTokens,true));
      return parseOpenAIJsonResponse_(retry,label+' retry');
    }
  });
}

function callOpenAIJson_(prompt){
  const apiKey=PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if(!apiKey)throw new Error('Missing OPENAI_API_KEY in Script Properties.');
  const request=vfcOpenAIJsonRequest_(apiKey,prompt,12000,false),
        response=vfcFetchOpenAIJson_(request);
  return parseOpenAIJsonResponse_(response,'OpenAI');
}

function parseOpenAIJsonResponse_(response,label){
  const name=label||'OpenAI';
  const code=response&&response.getResponseCode?response.getResponseCode():200;
  const raw=response&&response.getContentText?response.getContentText():String(response||'');
  let body;

  try{
    body=JSON.parse(raw);
  }catch(e){
    console.error(name+' invalid API JSON (HTTP '+code+'): '+String(raw).slice(0,2000));
    throw new Error(name+' returned invalid JSON (HTTP '+code+').');
  }

  if(body&&body.error){
    const msg=body.error.message||body.error.code||JSON.stringify(body.error);
    throw new Error(name+': '+msg);
  }
  if(code<200||code>=300){
    console.error(name+' HTTP '+code+': '+String(raw).slice(0,2000));
    throw new Error(name+' failed with HTTP '+code+'.');
  }

  const status=String(body&&body.status||'').toLowerCase();
  if(status==='incomplete'){
    const reason=body&&body.incomplete_details&&body.incomplete_details.reason?body.incomplete_details.reason:'unknown reason';
    console.warn(name+' incomplete response: '+String(raw).slice(0,3000));
    throw new Error(name+' response was incomplete ('+reason+').');
  }
  if(status&&status!=='completed'){
    console.warn(name+' response status '+status+': '+String(raw).slice(0,3000));
    throw new Error(name+' failed with status '+status+'.');
  }

  // Responses API may place usable text in output_text or in any output[].content[] item.
  const candidates=[],refusals=[];
  if(typeof body.output_text==='string'&&body.output_text.trim())candidates.push(body.output_text);

  if(Array.isArray(body.output)){
    body.output.forEach(function(item){
      if(!item)return;
      if(typeof item.text==='string'&&item.text.trim())candidates.push(item.text);
      if(Array.isArray(item.content)){
        item.content.forEach(function(part){
          if(!part)return;
          if(typeof part.text==='string'&&part.text.trim())candidates.push(part.text);
          if(typeof part.output_text==='string'&&part.output_text.trim())candidates.push(part.output_text);
          if(typeof part.refusal==='string'&&part.refusal.trim())refusals.push(part.refusal);
        });
      }
    });
  }

  if(refusals.length&&!candidates.length){
    throw new Error(name+' was refused: '+refusals.join(' ').slice(0,500));
  }
  if(!candidates.length){
    console.error(name+' response text not found: '+String(raw).slice(0,3000));
    throw new Error(name+' response text not found.');
  }

  for(let i=0;i<candidates.length;i++){
    const parsed=parseJsonCandidate_(candidates[i]);
    if(parsed!==null)return parsed;
  }

  console.error(name+' non-JSON model output: '+candidates.join('\n---\n').slice(0,4000));
  throw new Error(name+' returned non-JSON output.');
}

function parseJsonCandidate_(value){
  let text=String(value||'').trim();
  if(!text)return null;

  // Tolerate accidental markdown fences even though JSON mode requests raw JSON.
  text=text.replace(/^\`\`\`(?:json)?\s*/i,'').replace(/\s*\`\`\`$/,'').trim();

  try{return JSON.parse(text);}catch(e){}

  // Tolerate a short explanatory prefix/suffix by extracting the outer JSON object/array.
  const objStart=text.indexOf('{'),objEnd=text.lastIndexOf('}');
  if(objStart>=0&&objEnd>objStart){
    try{return JSON.parse(text.slice(objStart,objEnd+1));}catch(e){}
  }

  const arrStart=text.indexOf('['),arrEnd=text.lastIndexOf(']');
  if(arrStart>=0&&arrEnd>arrStart){
    try{return JSON.parse(text.slice(arrStart,arrEnd+1));}catch(e){}
  }

  return null;
}
function getLatestBatchSummary_(companyName,period){const rows=getSheetObjects_('Batch Summaries').filter(function(row){return sameText_(row.companyName,companyName)&&(!period||sameText_(row.detectedPeriod,period));});return rows.length?rows[rows.length-1]:null;}
function getSheetObjects_(sheetName){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)return[];const values=sheet.getDataRange().getValues();if(values.length<2)return[];const headers=values[0].map(normalizeHeader_);return values.slice(1).filter(function(row){return row.some(function(cell){return String(cell).trim()!=='';});}).map(function(row){const obj={};headers.forEach(function(header,index){obj[header]=row[index];});return obj;});}
function ensureSheetSchema_(sheetName,headers){const ss=SpreadsheetApp.getActiveSpreadsheet();let sheet=ss.getSheetByName(sheetName);if(!sheet)sheet=ss.insertSheet(sheetName);if(sheet.getLastRow()===0){sheet.appendRow(headers);return;}const current=sheet.getRange(1,1,1,Math.max(sheet.getLastColumn(),1)).getValues()[0].map(function(v){return String(v).trim();});headers.forEach(function(header){if(current.indexOf(header)===-1){current.push(header);sheet.getRange(1,current.length).setValue(header);}});}
function appendRow_(sheetName,row){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)throw new Error('Missing sheet: '+sheetName+'.');sheet.appendRow(row.map(cleanCell_));}
function appendRows_(sheetName,rows){if(!rows||!rows.length)return;const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);if(!sheet)throw new Error('Missing sheet: '+sheetName+'.');const clean=rows.map(function(row){return row.map(cleanCell_);});sheet.getRange(sheet.getLastRow()+1,1,clean.length,clean[0].length).setValues(clean);}
function cleanCell_(value){if(value===null||value===undefined)return'';if(Object.prototype.toString.call(value)==='[object Date]')return value;if(Array.isArray(value))return value.map(cleanCell_).filter(Boolean).join('\n');if(typeof value==='object')return Object.keys(value).map(function(key){return key+': '+cleanCell_(value[key]);}).join('\n');return String(value);}
function getOrCreateCompany_(companyName){
  const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Companies'),
        values=sheet.getDataRange().getValues();
  for(let i=1;i<values.length;i++){
    if(!sameText_(values[i][1],companyName))continue;
    const companyId=values[i][0]||Utilities.getUuid(),storedName=values[i][1]||companyName,storedFolderId=String(values[i][2]||'').trim();
    if(storedFolderId){
      try{
        const existingFolder=DriveApp.getFolderById(storedFolderId);
        existingFolder.getName(); // force an access check now, not later in BankRouter
        return{companyId:companyId,companyName:storedName,folderId:existingFolder.getId(),folderLink:existingFolder.getUrl()};
      }catch(e){
        console.warn('Repairing inaccessible company folder for '+storedName+': '+String(e&&e.message||e));
      }
    }
    const repairedFolder=getOrCreateSubFolder_(getOrCreateRootFolder_(),cleanFolderName_(storedName));
    sheet.getRange(i+1,1,1,4).setValues([[companyId,storedName,repairedFolder.getId(),repairedFolder.getUrl()]]);
    return{companyId:companyId,companyName:storedName,folderId:repairedFolder.getId(),folderLink:repairedFolder.getUrl()};
  }
  const folder=getOrCreateSubFolder_(getOrCreateRootFolder_(),cleanFolderName_(companyName)),companyId=Utilities.getUuid();
  sheet.appendRow([companyId,companyName,folder.getId(),folder.getUrl(),new Date()]);
  return{companyId:companyId,companyName:companyName,folderId:folder.getId(),folderLink:folder.getUrl()};
}
function seedDefaultLenders_(){const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Lenders'),existing=getSheetObjects_('Lenders').map(function(row){return String(row.lenderName||'').toLowerCase();});['Journey Capital','Merchant Growth','iCapital Financing','Canacap Funding'].forEach(function(name){if(existing.indexOf(name.toLowerCase())===-1)sheet.appendRow([Utilities.getUuid(),name,'Merchant Cash Advance','','Active',new Date()]);});}
function getOrCreateRootFolder_(){const folders=DriveApp.getFoldersByName(VFC_CONFIG.ROOT_FOLDER_NAME);return folders.hasNext()?folders.next():DriveApp.createFolder(VFC_CONFIG.ROOT_FOLDER_NAME);}
function getOrCreateSubFolder_(parent,name){const cleanName=cleanFolderName_(name),folders=parent.getFoldersByName(cleanName);return folders.hasNext()?folders.next():parent.createFolder(cleanName);}
function buildDetectedPeriod_(startDates,endDates){const all=(startDates||[]).concat(endDates||[]).filter(Boolean).sort(function(a,b){return a.getTime()-b.getTime();});if(!all.length)return{label:'Period Not Detected',earliest:'',latest:''};return{label:formatMonthYear_(all[0])+' to '+formatMonthYear_(all[all.length-1]),earliest:formatDate_(all[0]),latest:formatDate_(all[all.length-1])};}
function estimateMonthsCovered_(starts,ends,fallback){if(starts.length&&ends.length){const earliest=new Date(Math.min.apply(null,starts.map(function(d){return d.getTime();}))),latest=new Date(Math.max.apply(null,ends.map(function(d){return d.getTime();}))),days=Math.max(1,(latest-earliest)/(1000*60*60*24)+1);return Math.max(1,Math.round(days/30.4375));}return Math.max(1,fallback||1);}
function parseDateSafe_(value){if(!value)return null;const date=new Date(value);return isNaN(date.getTime())?null:date;}
function formatMonthYear_(date){return Utilities.formatDate(date,Session.getScriptTimeZone(),'MMM yyyy');}
function formatDate_(date){return Utilities.formatDate(date,Session.getScriptTimeZone(),'yyyy-MM-dd');}
function cleanFolderName_(name){return String(name||'Unknown').replace(/[\\/:*?"<>|]/g,'-').trim();}
function normalizeHeader_(header){return String(header||'').trim().replace(/[^a-zA-Z0-9]+(.)/g,function(_,chr){return chr.toUpperCase();}).replace(/^[A-Z]/,function(c){return c.toLowerCase();});}
function normalizeKey_(company,period){return String(company||'').trim().toLowerCase()+'|'+String(period||'').trim().toLowerCase();}
function sameText_(a,b){return String(a||'').trim().toLowerCase()===String(b||'').trim().toLowerCase();}
function unique_(items){const seen={};return items.filter(function(item){const key=String(item).trim().toLowerCase();if(!key||seen[key])return false;seen[key]=true;return true;});}
function normalizeDecision_(value){const text=String(value||'').trim().toLowerCase();if(text.indexOf('approv')>=0)return'Approved';if(text.indexOf('declin')>=0)return'Declined';if(text.indexOf('condition')>=0)return'Conditional';return value||'';}
function toNumber_(value){if(typeof value==='number')return isFinite(value)?value:0;const cleaned=String(value||'').replace(/[^0-9.\-]/g,''),number=parseFloat(cleaned);return isFinite(number)?number:0;}
function truthyFlag_(value){return /yes|true|detected|negative|1/i.test(String(value||''));}
function hasMeaningfulMca_(value){const text=String(cleanCell_(value)||'').trim();return!!text&&!/^(no|none|not detected|false|0)$/i.test(text);}
function clamp_(value,min,max){return Math.max(min,Math.min(max,value));}
function round2_(value){return Math.round((Number(value)||0)*100)/100;}
function median_(values){if(!values.length)return'';const middle=Math.floor(values.length/2);return values.length%2?values[middle]:Math.round((values[middle-1]+values[middle])/2*100)/100;}
function numericSimilarity_(a,b,floorScale){a=toNumber_(a);b=toNumber_(b);const scale=Math.max(Math.abs(a),Math.abs(b),floorScale||1);return clamp_(1-Math.abs(a-b)/scale,0,1);}