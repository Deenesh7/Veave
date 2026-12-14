module.exports = {
  ...require('./toolRegistry'),
  ...require('./agentOrchestrator'),
  ...require('./codeInspectionTools'),
  ...require('./specialistTools'),
  investigation: require('./investigation')
};
