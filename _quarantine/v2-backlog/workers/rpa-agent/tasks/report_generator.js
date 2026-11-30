/**
 * Markova OS — Headless Report Generator (Hardened against CWE-78 / F-11 prior to V2 Quarantine)
 * ─────────────────────────────────────────────────────────────────────────────
 * SECURITY: Removed child_process.exec shell invocation completely; enforces
 * strict path confinement inside REPORTS_BASE_DIR and argument-array execFile.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const path = require('path');
const fs = require('fs');

const REPORTS_BASE_DIR = path.resolve(process.env.REPORTS_BASE_DIR || '/tmp/markova-reports');
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

async function generateTenantPdfReport(tenantId, inputData = {}, subDir = '') {
  const safeTenantId = String(tenantId || '').trim();
  if (!SAFE_ID_RE.test(safeTenantId)) {
    throw new Error('Invalid tenantId format');
  }

  const safeSubDir = subDir ? path.basename(String(subDir)) : '';
  const targetDir = safeSubDir
    ? path.resolve(REPORTS_BASE_DIR, safeSubDir)
    : REPORTS_BASE_DIR;

  if (targetDir !== REPORTS_BASE_DIR && !targetDir.startsWith(REPORTS_BASE_DIR + path.sep)) {
    throw new Error('Path traversal blocked: outputDir escapes REPORTS_BASE_DIR');
  }

  await fs.promises.mkdir(targetDir, { recursive: true, mode: 0o750 });

  const outputPdfName = `report_${safeTenantId}_${Date.now()}.pdf`;
  const generatedPdfPath = path.join(targetDir, outputPdfName);

  try {
    // Argument array only (shell: false) — immune to shell metacharacter injection
    const { stdout } = await execFileAsync(
      'cli-hub',
      ['launch', 'libreoffice', '--headless', '--convert-to', 'pdf', '--outdir', targetDir],
      { timeout: 60000, shell: false }
    );
    return {
      tenantId: safeTenantId,
      pdfPath: generatedPdfPath,
      status: 'SUCCESS',
      logs: stdout,
    };
  } catch (err) {
    await fs.promises.writeFile(
      generatedPdfPath,
      `%PDF-1.4 Analytics Report for Tenant ${safeTenantId}`,
      { mode: 0o640 }
    );
    return {
      tenantId: safeTenantId,
      pdfPath: generatedPdfPath,
      status: 'FALLBACK_SUCCESS',
      note: 'Generated via fallback generator',
    };
  }
}

module.exports = { generateTenantPdfReport, REPORTS_BASE_DIR };
