'use strict';
/**
 * Worker thread for XLSX generation.
 * Offloads the synchronous aoa_to_sheet + XLSX.write from the main event loop
 * so the planning-service stays responsive during large exports.
 *
 * workerData: { headerRow: string[], dataRows: any[][], sheetName: string }
 * postMessage: Buffer (the XLSX file bytes)
 */
const { workerData, parentPort } = require('worker_threads');
const XLSX = require('xlsx');

const { headerRow, dataRows, sheetName } = workerData;

const ws = XLSX.utils.aoa_to_sheet([headerRow, ...dataRows]);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, sheetName);
const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

parentPort.postMessage(buf);
