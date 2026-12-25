// Demo issue set: exactly what a SonarQube scan reports for the two files in
// sample-target/. Demo mode never talks to SonarQube, so the crew can be shown
// and reviewed without the customer's credentials or their code.
//
// The shapes below are the SonarQube /api/issues/search shapes, so nothing
// downstream can tell the difference between demo and real input.

import { PACKAGE_ROOT } from './config.mjs';

export const DEMO_PROJECT_KEY = 'demo_storefront';

/** Absolute path of the sample repository the demo operates on. */
export function demoTargetRoot() {
  return PACKAGE_ROOT;
}

const ORDER_UTILS = 'sample-target/order-utils.mjs';
const PRICE_CALC = 'sample-target/price-calc.mjs';

function issue({ key, rule, severity, type, file, line, message, effort }) {
  return {
    key,
    rule,
    severity,
    type,
    component: `${DEMO_PROJECT_KEY}:${file}`,
    project: DEMO_PROJECT_KEY,
    line,
    message,
    effort,
    debt: effort,
    status: 'OPEN',
    resolution: '',
    textRange: {
      startLine: line,
      endLine: line,
      startOffset: 0,
      endOffset: 0,
    },
  };
}

/**
 * @param {{projectKey?: string}} [options]
 * @returns {Array<object>} raw SonarQube-shaped issues for the sample files
 */
export function demoIssues(options = {}) {
  const projectKey = options.projectKey || DEMO_PROJECT_KEY;
  const issues = [
    issue({
      key: 'AXk9Q01demoS3504a',
      rule: 'javascript:S3504',
      severity: 'MAJOR',
      type: 'CODE_SMELL',
      file: ORDER_UTILS,
      line: 7,
      message: 'Unexpected var, use let or const instead.',
      effort: '5min',
    }),
    issue({
      key: 'AXk9Q02demoS3504b',
      rule: 'javascript:S3504',
      severity: 'MAJOR',
      type: 'CODE_SMELL',
      file: ORDER_UTILS,
      line: 10,
      message: 'Unexpected var, use let or const instead.',
      effort: '5min',
    }),
    issue({
      key: 'AXk9Q03demoS1172',
      rule: 'javascript:S1172',
      severity: 'MAJOR',
      type: 'CODE_SMELL',
      file: PRICE_CALC,
      line: 6,
      message: 'Remove the unused function parameter "digits".',
      effort: '10min',
    }),
    issue({
      key: 'AXk9Q04demoS3504c',
      rule: 'javascript:S3504',
      severity: 'MAJOR',
      type: 'CODE_SMELL',
      file: ORDER_UTILS,
      line: 12,
      message: 'Unexpected var, use let or const instead.',
      effort: '30min',
    }),
    issue({
      key: 'AXk9Q05demoS1116',
      rule: 'javascript:S1116',
      severity: 'MINOR',
      type: 'CODE_SMELL',
      file: ORDER_UTILS,
      line: 14,
      message: 'Unnecessary semicolon.',
      effort: '1min',
    }),
    issue({
      key: 'AXk9Q06demoS1481',
      rule: 'javascript:S1481',
      severity: 'MINOR',
      type: 'CODE_SMELL',
      file: ORDER_UTILS,
      line: 11,
      message: 'Remove the unused local variable "count".',
      effort: '5min',
    }),
    issue({
      key: 'AXk9Q07demoS3776',
      rule: 'javascript:S3776',
      severity: 'CRITICAL',
      type: 'CODE_SMELL',
      file: ORDER_UTILS,
      line: 9,
      message: 'Refactor this function to reduce its Cognitive Complexity from 18 to the 15 allowed.',
      effort: '1h',
    }),
    issue({
      key: 'AXk9Q08demoS2068',
      rule: 'javascript:S2068',
      severity: 'BLOCKER',
      type: 'VULNERABILITY',
      file: PRICE_CALC,
      line: 14,
      message: 'Revoke and change this credential, as it is compromised.',
      effort: '30min',
    }),
  ];

  if (projectKey === DEMO_PROJECT_KEY) return issues;
  return issues.map((entry) => ({
    ...entry,
    project: projectKey,
    component: `${projectKey}:${entry.component.split(':').slice(1).join(':')}`,
  }));
}
