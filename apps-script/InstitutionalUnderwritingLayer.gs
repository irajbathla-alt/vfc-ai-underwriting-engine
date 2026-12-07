const VFC_SIMPLE_CONFIG = {
  MODEL_VERSION: 'VFC-SUPERVISED-PRODUCTION-9.0',
  MAX_COMPARABLE_CASES: 12,
  MAX_APPROVAL_CASES: 8,
  MIN_SIMILARITY: 0.40,
  ROUNDING: 500,
  MIN_AMOUNT: 5000
};

/**
 * Single production underwriting path.
 *
 * Flow:
 * uploaded statements -> validated banking features -> closest historical
 * training outcomes -> maximum recommended loan.
 *
 * Production uses validated banking, closest historical outcomes, and a
 * supervised lender-learning overlay trained from recorded approvals/declines.
 * OpenAI does not train the model or change Our Max.
 */
function generateInstitutionalAssessmentSafe(companyOrRequest, requestedPeriod) {
  const request = normalizeAssessmentRequest_(companyOrRequest, requestedPeriod);
  const companyName = request.companyName;
  const period = resolveLatestAssessmentPeriod_(companyName, request.period);

  const debtSignalRefresh = {
    ok: true,
    currentBorrowerOnly: true,
    historicalPdfReprocessing: false
  };

  const current = typeof getValidatedBankingFeatures_ === 'function'
    ? getValidatedBankingFeatures_(companyName, period)
    : buildPowerFeatures_(companyName, period);
  if (!current || !current.statementCount) {
    throw new Error('No bank-statement summaries were found for this company and period.');
  }
  const grossDeposits = Math.max(0, toNumber_(current.averageMonthlyDeposits));
  const operatingDeposits = simpleOperatingDeposits_(current);
  const capacityDeposits = simpleNetCapacityDeposits_(current);

  const outcomes = collectHistoricalOutcomes_().filter(function(row) {
    return !(sameText_(row.companyName, companyName) && simplePeriodMatches_(row.period, period));
  });

  if (!outcomes.length) {
    throw new Error('No historical lender outcomes are available. Add approved and declined training files first.');
  }

  const fundamental = calculateFundamentalScore_(current);
  const comparables = simpleBuildComparableCases_(current, outcomes);
  const closestCases = comparables.slice(0, VFC_SIMPLE_CONFIG.MAX_COMPARABLE_CASES);
  const closestApprovals = closestCases.filter(function(row) {
    return row.isPositive && row.approvedAmount > 0;
  }).slice(0, VFC_SIMPLE_CONFIG.MAX_APPROVAL_CASES);

  const historicalAmount = simpleHistoricalAmount_(closestApprovals);
  const bankingAmount = simpleBankingAmount_(current, fundamental);
  const approvalRate = simpleApprovalRate_(closestCases);
  const risk = simpleRiskAdjustment_(current, fundamental);
  const rankings = simpleBuildLenderRankings_(comparables, current, outcomes);
  const learningOverlay = simpleLearningOverlay_(rankings);
  const learnedHistoricalAmount = learningOverlay.learnedAmount > 0
    ? historicalAmount * (1 - learningOverlay.amountBlendWeight) + learningOverlay.learnedAmount * learningOverlay.amountBlendWeight
    : historicalAmount;

  let historicalWeight = 0;
  if (closestApprovals.length >= 5) historicalWeight = 0.85;
  else if (closestApprovals.length >= 3) historicalWeight = 0.78;
  else if (closestApprovals.length > 0) historicalWeight = 0.65;

  let maximumLoanAmount = learnedHistoricalAmount > 0
    ? learnedHistoricalAmount * historicalWeight + bankingAmount * (1 - historicalWeight)
    : bankingAmount * 0.75;

  let approvalAdjustment = 1;
  if (closestCases.length >= 3) {
    if (approvalRate < 0.35) approvalAdjustment = 0.80;
    else if (approvalRate < 0.50) approvalAdjustment = 0.88;
    else if (approvalRate < 0.65) approvalAdjustment = 0.95;
  }

  maximumLoanAmount *= approvalAdjustment;
  maximumLoanAmount *= learningOverlay.approvalFactor;
  maximumLoanAmount *= risk.factor;

  if (
    learnedHistoricalAmount > 0 &&
    closestApprovals.length >= 3 &&
    approvalRate >= 0.50 &&
    risk.factor >= 0.95
  ) {
    maximumLoanAmount = Math.max(maximumLoanAmount, learnedHistoricalAmount * 0.90);
  }

  const score = toNumber_(fundamental.score);
  const marketCap = capacityDeposits * (score >= 75 ? 1.25 : score >= 60 ? 1.05 : 0.85);
  if (marketCap > 0) {
    maximumLoanAmount = Math.min(maximumLoanAmount, marketCap);
  }

  maximumLoanAmount = roundToNearest_(
    Math.max(0, maximumLoanAmount),
    VFC_SIMPLE_CONFIG.ROUNDING
  );

  if (score < 40 || !operatingDeposits || !capacityDeposits) maximumLoanAmount = 0;
  if (
    maximumLoanAmount > 0 &&
    maximumLoanAmount < VFC_SIMPLE_CONFIG.MIN_AMOUNT &&
    score >= 45 && marketCap >= VFC_SIMPLE_CONFIG.MIN_AMOUNT
  ) {
    maximumLoanAmount = VFC_SIMPLE_CONFIG.MIN_AMOUNT;
  }

  const confidenceScore = simpleConfidenceScore_(
    closestApprovals,
    closestCases,
    fundamental,
    current
  );
  const confidence = simpleConfidenceLabel_(confidenceScore);
  const assessmentId = Utilities.getUuid();

  const closestHistoricalApprovals = closestApprovals.slice(0, 5).map(function(row) {
    return {
      companyName: row.companyName,
      lenderName: row.lenderName,
      decision: row.decision,
      similarityScore: Math.round(row.similarity * 100),
      actualApprovedAmount: row.approvedAmount,
      depositAdjustedAmount: roundToNearest_(row.adjustedAmount, VFC_SIMPLE_CONFIG.ROUNDING)
    };
  });

  const calculationNotes = [
    'Closest training cases reviewed: ' + closestCases.length,
    'Closest approved or conditional cases used: ' + closestApprovals.length,
    'Historical comparable amount: ' + roundToNearest_(historicalAmount, VFC_SIMPLE_CONFIG.ROUNDING),
    'Learned historical amount: ' + roundToNearest_(learnedHistoricalAmount, VFC_SIMPLE_CONFIG.ROUNDING),
    'Current banking amount: ' + roundToNearest_(bankingAmount, VFC_SIMPLE_CONFIG.ROUNDING),
    'Supervised learning models active: ' + learningOverlay.activeModels,
    learningOverlay.topProbability===null
      ? 'Supervised approval probability: insufficient lender history'
      : 'Top learned lender approval probability: ' + Math.round(learningOverlay.topProbability * 100) + '%',
    'Observed approval rate among closest cases: ' + Math.round(approvalRate * 100) + '%',
    'Current banking-risk factor: ' + Math.round(risk.factor * 100) + '%',
    'Validated months reviewed: ' + toNumber_(current.monthsCovered),
    'Validated gross monthly deposits: ' + roundToNearest_(grossDeposits, 1),
    'Estimated operating monthly deposits: ' + roundToNearest_(operatingDeposits, 1),
    'Detected recurring financing debt service: ' + roundToNearest_(toNumber_(current.existingMonthlyDebtService), 1),
    'Operating deposits after confirmed monthly debt: ' + roundToNearest_(capacityDeposits, 1),
    risk.reasons.length
      ? 'Banking-risk adjustments: ' + risk.reasons.join(', ')
      : 'No material banking-risk reduction applied.'
  ];

  const inputWarnings = current.inputQualityAudit && Array.isArray(current.inputQualityAudit.warnings)
    ? current.inputQualityAudit.warnings
    : [];
  inputWarnings.forEach(function(note) {
    calculationNotes.push('Input quality: ' + note);
  });

  const lendingCapacity = {
    recommendedAmount: maximumLoanAmount,
    stretchAmount: maximumLoanAmount,
    confidence: confidence,
    confidenceScore: confidenceScore,
    historicalAnchor: roundToNearest_(learnedHistoricalAmount, VFC_SIMPLE_CONFIG.ROUNDING),
    cashFlowCapacity: roundToNearest_(bankingAmount, VFC_SIMPLE_CONFIG.ROUNDING),
    revenueCapacity: roundToNearest_(marketCap, VFC_SIMPLE_CONFIG.ROUNDING),
    calculationNotes: calculationNotes
  };

  const underwritingSummary = {
    summary: maximumLoanAmount > 0 ? 'Maximum recommended loan' : 'Manual review required',
    recommended_amount: maximumLoanAmount,
    stretch_amount: maximumLoanAmount,
    strongest_lender: rankings.length ? rankings[0].lenderName : '',
    explanation:
      'The recommendation is based on the closest historical lender outcomes in the Training Data and the current bank-statement profile.',
    fundamental_score: score,
    risk_grade: fundamental.grade || '',
    key_strengths: fundamental.strengths || [],
    key_risks: fundamental.risks || []
  };

  return JSON.parse(JSON.stringify({
    ok: true,
    assessmentId: assessmentId,
    modelVersion: VFC_SIMPLE_CONFIG.MODEL_VERSION,
    activeProductionModel: VFC_SIMPLE_CONFIG.MODEL_VERSION,
    companyName: companyName,
    period: period,
    currentFeatures: current,
    fundamentalScorecard: fundamental,
    lendingCapacity: lendingCapacity,
    lenderRankings: rankings,
    underwritingSummary: underwritingSummary,
    institutionalAssessment: {
      modelVersion: VFC_SIMPLE_CONFIG.MODEL_VERSION,
      maximumLoanAmount: maximumLoanAmount,
      amountConfidence: confidence,
      amountConfidenceScore: confidenceScore,
      businessHealthScore: score,
      riskGrade: fundamental.grade || '',
      averageMonthlyDeposits: grossDeposits,
      estimatedOperatingMonthlyDeposits: toNumber_(current.estimatedOperatingMonthlyDeposits),
      capacityMonthlyDeposits: capacityDeposits,
      existingMonthlyDebtService: toNumber_(current.existingMonthlyDebtService),
      otherRecurringMonthlyObligations: toNumber_(current.otherRecurringMonthlyObligations),
      debtServiceToDepositsRatio: toNumber_(current.debtServiceToDepositsRatio),
      detectedFinancingCredits: toNumber_(current.detectedFinancingCredits),
      activeDebtObligations: current.debtProfile && Array.isArray(current.debtProfile.activeDebtObligations)
        ? current.debtProfile.activeDebtObligations
        : [],
      otherRecurringObligations: current.debtProfile && Array.isArray(current.debtProfile.otherRecurringObligations)
        ? current.debtProfile.otherRecurringObligations
        : [],
      inputQualityWarnings: inputWarnings,
      debtSignalRefreshStatus: debtSignalRefresh || {},
      historicalExpectedAmount: roundToNearest_(historicalAmount, VFC_SIMPLE_CONFIG.ROUNDING),
      learnedHistoricalAmount: roundToNearest_(learnedHistoricalAmount, VFC_SIMPLE_CONFIG.ROUNDING),
      currentBankingAmount: roundToNearest_(bankingAmount, VFC_SIMPLE_CONFIG.ROUNDING),
      supervisedLearningActive: learningOverlay.active,
      supervisedModelsActive: learningOverlay.activeModels,
      topLearnedApprovalProbability: learningOverlay.topProbability===null?'':Math.round(learningOverlay.topProbability*100),
      learningVersion: typeof VFC_POWER_CONFIG!=='undefined'?VFC_POWER_CONFIG.LEARNING_VERSION:'',
      comparableCases: closestCases.length,
      comparableApprovals: closestApprovals.length,
      observedApprovalRate: Math.round(approvalRate * 100),
      strongestLender: rankings.length ? rankings[0].lenderName : '',
      closestHistoricalApprovals: closestHistoricalApprovals,
      calculationNotes: calculationNotes,
      strengths: fundamental.strengths || [],
      risks: fundamental.risks || [],
      decision: maximumLoanAmount > 0
        ? 'Maximum recommended loan'
        : 'No automated loan amount recommended',
      methodologyNote:
        'One production model is active: closest historical outcomes are scaled to validated operating deposits, while banking capacity and the final revenue cap use operating deposits after confirmed recurring financing debt. Gross deposits remain visible for audit but do not size Our Max when an operating-deposit estimate is available.'
    },
    disclaimer:
      'VFC internal decision support only. This recommendation is based on uploaded bank statements and recorded historical lender outcomes and is not a lender approval or guarantee.'
  }));
}

function simpleBuildComparableCases_(current, outcomes) {
  const currentDeposits = simpleOperatingDeposits_(current);
  const cases = [];

  (outcomes || []).forEach(function(outcome) {
    const decision = simpleDecision_(outcome.decision);
    if (!decision || !outcome.companyName) return;

    let features;
    try {
      features = typeof buildPowerFeatures_ === 'function'
        ? buildPowerFeatures_(outcome.companyName, outcome.period)
        : buildFeaturesForCase_(outcome.companyName, outcome.period);
    } catch (error) {
      return;
    }

    if (!features || !features.statementCount || !toNumber_(features.averageMonthlyDeposits)) return;

    const similarity = powerSimilarity_(current, features);
    if (similarity < VFC_SIMPLE_CONFIG.MIN_SIMILARITY) return;

    const approvedAmount = Math.max(0, toNumber_(outcome.approvedAmount));
    const historicalDeposits = simpleOperatingDeposits_(features);
    if (!(historicalDeposits > 0)) return;
    const depositRatio = clamp_(currentDeposits / historicalDeposits, 0.60, 1.45);
    const isPositive = decision === 'Approved' || decision === 'Conditional';

    cases.push({
      companyName: outcome.companyName || '',
      period: outcome.period || '',
      lenderName: outcome.lenderName || 'Unknown lender',
      decision: decision,
      declineReason: outcome.declineReason || '',
      approvedAmount: approvedAmount,
      adjustedAmount: isPositive && approvedAmount > 0
        ? approvedAmount * depositRatio
        : 0,
      similarity: similarity,
      isPositive: isPositive,
      decisionWeight: decision === 'Conditional' ? 0.85 : 1
    });
  });

  cases.sort(function(a, b) {
    return b.similarity - a.similarity;
  });
  return cases;
}

function simpleHistoricalAmount_(approvals) {
  if (!approvals || !approvals.length) return 0;

  let weightedTotal = 0;
  let totalWeight = 0;
  const weightedRows = [];

  approvals.forEach(function(row) {
    const weight = Math.pow(Math.max(0.05, row.similarity), 2) * row.decisionWeight;
    weightedTotal += row.adjustedAmount * weight;
    totalWeight += weight;
    weightedRows.push({ value: row.adjustedAmount, weight: weight });
  });

  const weightedAverage = totalWeight ? weightedTotal / totalWeight : 0;
  const weightedMedian = simpleWeightedMedian_(weightedRows);
  return weightedAverage * 0.65 + weightedMedian * 0.35;
}

function simpleWeightedMedian_(rows) {
  if (!rows || !rows.length) return 0;
  const sorted = rows.slice().sort(function(a, b) { return a.value - b.value; });
  const total = sorted.reduce(function(sum, row) { return sum + row.weight; }, 0);
  let running = 0;
  for (let i = 0; i < sorted.length; i++) {
    running += sorted[i].weight;
    if (running >= total / 2) return sorted[i].value;
  }
  return sorted[sorted.length - 1].value;
}

function simpleApprovalRate_(cases) {
  if (!cases || !cases.length) return 0;
  let positive = 0;
  let total = 0;
  cases.forEach(function(row) {
    const weight = Math.max(0.05, row.similarity);
    total += weight;
    if (row.decision === 'Approved') positive += weight;
    else if (row.decision === 'Conditional') positive += weight * 0.65;
  });
  return total ? positive / total : 0;
}

function simpleBankingAmount_(features, fundamental) {
  const deposits = simpleNetCapacityDeposits_(features);
  const score = toNumber_(fundamental.score);
  const multiple = score >= 82 ? 1.05 :
    score >= 70 ? 0.90 :
    score >= 58 ? 0.75 :
    score >= 45 ? 0.55 : 0.35;
  return deposits * multiple;
}

function simpleRiskAdjustment_(features, fundamental) {
  let factor = 1;
  const reasons = [];
  const debtRatio = simpleDebtBurdenRatio_(features);

  if (debtRatio > 0.30) {
    factor *= 0.82;
    reasons.push('confirmed debt exceeds 30% of operating deposits');
  } else if (debtRatio > 0.20) {
    factor *= 0.90;
    reasons.push('confirmed debt exceeds 20% of operating deposits');
  } else if (debtRatio > 0.10) {
    factor *= 0.95;
    reasons.push('confirmed debt exceeds 10% of operating deposits');
  }

  if (toNumber_(features.nsfPerMonth) > 2) {
    factor *= 0.88;
    reasons.push('frequent NSF activity');
  }
  if (features.suspectedStacking) {
    factor *= 0.85;
    reasons.push('possible stacking');
  }
  if (features.negativeBalanceFlag && features.overdraftFlag) {
    factor *= 0.90;
    reasons.push('negative balance and overdraft activity');
  }
  if (toNumber_(features.depositTrend) < -0.20) {
    factor *= 0.90;
    reasons.push('material deposit decline');
  }
  if (toNumber_(features.depositVolatility) > 0.65) {
    factor *= 0.93;
    reasons.push('high deposit volatility');
  }
  if (toNumber_(fundamental.dataQualityScore) < 50) {
    factor *= 0.90;
    reasons.push('low data quality');
  }

  return {
    factor: clamp_(factor, 0.65, 1),
    reasons: reasons
  };
}

function simpleOperatingDeposits_(features) {
  features = features || {};
  const gross = Math.max(0, toNumber_(features.averageMonthlyDeposits));
  const hasOperating = features.estimatedOperatingMonthlyDeposits !== undefined && features.estimatedOperatingMonthlyDeposits !== null && features.estimatedOperatingMonthlyDeposits !== '';
  if (!hasOperating) return gross;
  const operating = Math.max(0, toNumber_(features.estimatedOperatingMonthlyDeposits));
  return gross > 0 ? Math.min(gross, operating) : operating;
}

function simpleNetCapacityDeposits_(features) {
  return Math.max(0, simpleOperatingDeposits_(features) - Math.max(0, toNumber_(features && features.existingMonthlyDebtService)));
}

function simpleDebtBurdenRatio_(features) {
  const operating = simpleOperatingDeposits_(features);
  const debt = Math.max(0, toNumber_(features && features.existingMonthlyDebtService));
  return debt > 0 ? (operating > 0 ? debt / operating : 1) : 0;
}

function runInstitutionalUnderwritingSelfTests() {
  const results = [];
  function test(name, fn) { try { results.push({name:name,pass:true,detail:String(fn()||'')}); } catch (e) { results.push({name:name,pass:false,detail:String(e&&e.message||e)}); } }
  function close(actual, expected, tolerance, label) { if (Math.abs(Number(actual||0)-Number(expected||0)) > (tolerance==null?.02:tolerance)) throw new Error((label||'value')+' expected '+expected+' got '+actual); }
  test('Operating deposits override gross deposits for capacity',function(){const f={averageMonthlyDeposits:100000,estimatedOperatingMonthlyDeposits:60000,existingMonthlyDebtService:10000};close(simpleOperatingDeposits_(f),60000,.001,'operating');close(simpleNetCapacityDeposits_(f),50000,.001,'net');return'$50000';});
  test('Banking amount subtracts confirmed debt before score multiple',function(){const f={averageMonthlyDeposits:100000,estimatedOperatingMonthlyDeposits:60000,existingMonthlyDebtService:10000};close(simpleBankingAmount_(f,{score:70}),45000,.001,'banking amount');return'$45000';});
  test('Legacy cases without operating facts fall back to gross deposits',function(){const f={averageMonthlyDeposits:100000,existingMonthlyDebtService:10000};close(simpleOperatingDeposits_(f),100000,.001,'legacy operating');close(simpleNetCapacityDeposits_(f),90000,.001,'legacy net');return'$90000';});
  test('Debt burden applies a deterministic operating-cash adjustment',function(){const r=simpleRiskAdjustment_({averageMonthlyDeposits:100000,estimatedOperatingMonthlyDeposits:60000,existingMonthlyDebtService:10000},{dataQualityScore:100});close(r.factor,.95,.0001,'risk factor');return'95%';});
  test('Supervised learner separates synthetic approvals from declines',function(){if(typeof vfcMlFitLogistic_!=='function')throw new Error('learning function missing');const fit=vfcMlFitLogistic_([[-2],[-1.2],[1.2],[2]], [0,0,1,1]);const low=vfcMlSigmoid_(fit.intercept+vfcMlDot_(fit.coefficients,[-1.5])),high=vfcMlSigmoid_(fit.intercept+vfcMlDot_(fit.coefficients,[1.5]));if(!(high>low&&high>.5&&low<.5))throw new Error('learner did not separate classes');return Math.round(low*100)+'% -> '+Math.round(high*100)+'%';});
  test('Learning overlay stays neutral without trained models',function(){const r=simpleLearningOverlay_([]);close(r.approvalFactor,1,.0001,'neutral factor');close(r.amountBlendWeight,0,.0001,'neutral amount weight');return'neutral';});
  const failed=results.filter(function(x){return!x.pass;});
  return{ok:failed.length===0,modelVersion:VFC_SIMPLE_CONFIG.MODEL_VERSION,total:results.length,passed:results.length-failed.length,failed:failed.length,results:results};
}

function simpleConfidenceScore_(approvals, cases, fundamental, features) {
  const averageSimilarity = approvals.length
    ? approvals.reduce(function(sum, row) { return sum + row.similarity; }, 0) / approvals.length
    : cases.length
      ? cases.reduce(function(sum, row) { return sum + row.similarity; }, 0) / cases.length
      : 0;

  return clamp_(Math.round(
    Math.min(100, approvals.length / 6 * 100) * 0.40 +
    Math.min(100, averageSimilarity * 100) * 0.35 +
    toNumber_(fundamental.dataQualityScore) * 0.15 +
    Math.min(100, toNumber_(features.monthsCovered) / 6 * 100) * 0.10
  ), 0, 100);
}

function simpleBuildLenderRankings_(comparables, current, outcomes) {
  const lenderNames = unique_((outcomes || comparables || []).map(function(row) {
    return row.lenderName;
  }).filter(Boolean));

  return lenderNames.map(function(lenderName) {
    const rows = (comparables || []).filter(function(row) {
      return sameText_(row.lenderName, lenderName);
    }).slice(0, VFC_SIMPLE_CONFIG.MAX_COMPARABLE_CASES);

    const approvals = rows.filter(function(row) {
      return row.isPositive && row.approvedAmount > 0;
    });
    const declines = rows.filter(function(row) {
      return row.decision === 'Declined';
    });
    const approvalRate = simpleApprovalRate_(rows);
    const averageSimilarity = rows.length
      ? rows.reduce(function(sum, row) { return sum + row.similarity; }, 0) / rows.length
      : 0;
    const observedScore = rows.length ? Math.round(averageSimilarity * 60 + approvalRate * 40) : 50;

    let learnedModel=null,learned={available:false,approvalProbability:null,blendWeight:0,approvedAmount:0};
    try {
      if(typeof vfcMlGetOrTrainModel_==='function' && typeof vfcMlPredict_==='function'){
        learnedModel=vfcMlGetOrTrainModel_(lenderName,outcomes||[]);
        learned=vfcMlPredict_(learnedModel,current||{});
      }
    } catch(e) {
      learnedModel=null;
      learned={available:false,approvalProbability:null,blendWeight:0,approvedAmount:0};
    }

    const score = learned.available
      ? Math.round(observedScore*(1-learned.blendWeight) + learned.approvalProbability*100*learned.blendWeight)
      : observedScore;
    const amounts = approvals.map(function(row) {
      return row.approvedAmount;
    }).sort(function(a, b) { return a - b; });

    return {
      lenderName: lenderName,
      compositeScore: score,
      observedScore: observedScore,
      observedFit: simpleFitLabel_(score, rows.length),
      confidence: learned.available && learnedModel.sampleCount>=10 ? 'High' : rows.length >= 6 && approvals.length >= 3 ? 'High' : rows.length >= 3 ? 'Moderate' : 'Low',
      historicalCases: learnedModel&&learnedModel.sampleCount?learnedModel.sampleCount:rows.length,
      similarCases: rows.length,
      similarApprovals: approvals.length,
      similarDeclines: declines.length,
      observedApprovalRate: rows.length ? Math.round(approvalRate * 100) + '%' : 'N/A',
      lowApprovedAmount: amounts.length ? amounts[0] : '',
      medianApprovedAmount: amounts.length ? median_(amounts) : '',
      highApprovedAmount: amounts.length ? amounts[amounts.length - 1] : '',
      learnedApprovalProbability: learned.available ? Math.round(learned.approvalProbability*100) : '',
      learnedModelWeight: learned.available ? Math.round(learned.blendWeight*100)+'%' : '',
      learnedApprovedAmount: learned.available && learned.approvedAmount>0 ? learned.approvedAmount : '',
      learningStatus: learnedModel&&learnedModel.status?learnedModel.status:'NO_MODEL',
      learningVersion: learnedModel&&learnedModel.learningVersion?learnedModel.learningVersion:'',
      learningSamples: learnedModel&&learnedModel.sampleCount?learnedModel.sampleCount:0,
      reasoning: (approvals.length + ' of ' + rows.length + ' closest training cases were approved or conditional.') +
        (learned.available ? ' Supervised model probability: '+Math.round(learned.approvalProbability*100)+'%.' : ''),
      risks: unique_(declines.map(function(row) { return row.declineReason; }).filter(Boolean)).slice(0, 4),
      conditions: []
    };
  }).sort(function(a, b) {
    return b.compositeScore - a.compositeScore;
  });
}

function simpleLearningOverlay_(rankings) {
  const learned=(rankings||[]).filter(function(row){
    return row.learningStatus==='TRAINED' && row.learnedApprovalProbability!=='' && row.learnedApprovalProbability!==null;
  });
  if(!learned.length)return{active:false,activeModels:0,topProbability:null,learnedAmount:0,amountBlendWeight:0,approvalFactor:1};
  const top=learned.slice().sort(function(a,b){return toNumber_(b.learnedApprovalProbability)-toNumber_(a.learnedApprovalProbability);})[0];
  const amounts=learned.filter(function(row){return toNumber_(row.learnedApprovedAmount)>0;});
  let learnedAmount=0,totalWeight=0;
  amounts.forEach(function(row,index){
    const probability=clamp_(toNumber_(row.learnedApprovalProbability)/100,0,1);
    const modelWeight=clamp_(parseFloat(String(row.learnedModelWeight||'0').replace('%',''))/100,0,1);
    const weight=Math.max(0.05,probability*modelWeight)/(index+1);
    learnedAmount+=toNumber_(row.learnedApprovedAmount)*weight;totalWeight+=weight;
  });
  learnedAmount=totalWeight?learnedAmount/totalWeight:0;
  const topProbability=clamp_(toNumber_(top.learnedApprovalProbability)/100,0,1);
  const sampleStrength=clamp_(toNumber_(top.learningSamples)/20,0,1);
  const amountBlendWeight=learnedAmount>0?clamp_(0.10+sampleStrength*0.20,0.10,0.30):0;
  let approvalFactor=1;
  if(topProbability<0.30)approvalFactor=0.90;
  else if(topProbability<0.45)approvalFactor=0.96;
  else if(topProbability>0.75)approvalFactor=1.03;
  return{
    active:true,activeModels:learned.length,topProbability:topProbability,
    learnedAmount:learnedAmount,amountBlendWeight:amountBlendWeight,
    approvalFactor:approvalFactor
  };
}

function simpleDecision_(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text.indexOf('approv') >= 0) return 'Approved';
  if (text.indexOf('condition') >= 0) return 'Conditional';
  if (text.indexOf('declin') >= 0 || text.indexOf('reject') >= 0) return 'Declined';
  return '';
}

function simpleFitLabel_(score, cases) {
  if (cases < 2) return 'Insufficient history';
  return score >= 80 ? 'Strong fit' :
    score >= 68 ? 'Good fit' :
    score >= 55 ? 'Caution' : 'Weak fit';
}

function simpleConfidenceLabel_(score) {
  return score >= 80 ? 'High' : score >= 60 ? 'Moderate' : 'Low';
}

function simplePeriodMatches_(left, right) {
  if (sameText_(left, right)) return true;
  const clean = function(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  };
  return clean(left) === clean(right);
}

function getProductionModelStatus() {
  return {
    modelVersion: VFC_SIMPLE_CONFIG.MODEL_VERSION,
    activeLayers: 2,
    amountSource: 'Historical Training Data plus validated current banking checks',
    openAIChangesAmount: false,
    patternLearningActive: typeof vfcMlPredict_ === 'function',
    supervisedLearningActive: typeof vfcMlPredict_ === 'function',
    learningVersion: typeof VFC_POWER_CONFIG!=='undefined'?VFC_POWER_CONFIG.LEARNING_VERSION:'',
    learningModelType: 'Lender-specific regularized logistic regression with ridge amount regression',
    learningRequiresOpenAI: false,
    regressionFloorActive: false,
    termSizingActive: false,
    shadowModelActive: false,
    recurringDebtExtractionActive: typeof getValidatedBankingFeatures_ === 'function',
    recurringDebtChangesFormula: false,
    legacySheetCleanupActive: false
  };
}
