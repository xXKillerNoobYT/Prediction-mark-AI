'use strict';

function parseDecision(data) {
  const answer = data?.answers?.action;
  const choices = ['WAIT', 'YES', 'NO'];
  if (!data || typeof data.model !== 'string' || !data.model || data.model.length > 120
    || !Number.isFinite(data.usage?.cost) || data.usage.cost < 0
    || answer?.type !== 'choice' || !choices.includes(answer.choice)
    || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1
    || !answer.probabilities
    || Object.keys(answer.probabilities).length !== 3
    || !choices.every(key => Number.isFinite(answer.probabilities[key])
      && answer.probabilities[key] >= 0 && answer.probabilities[key] <= 1)
    || Math.abs(choices.reduce((sum, key) => sum + answer.probabilities[key], 0) - 1) > 0.001) {
    throw Error('invalid decision');
  }
  return {
    choice:answer.choice, confidence:answer.confidence,
    probabilities:answer.probabilities, model:data.model, cost:data.usage.cost,
  };
}


module.exports = {parseDecision};
