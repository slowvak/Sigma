// Copyright Bradley J Erickson, 2026.
const API_BASE = '/api/v1';

export async function uploadVolumes(files) {
  const form = new FormData();
  for (const f of files) form.append('files', f, f.name);
  const response = await fetch(`${API_BASE}/volumes/upload`, { method: 'POST', body: form });
  if (!response.ok) throw new Error(`Upload failed: ${response.status}`);
  return response.json();
}

export async function fetchVolumes() {
  const response = await fetch(`${API_BASE}/volumes`);
  if (!response.ok) throw new Error(`Failed to fetch volumes: ${response.status}`);
  return response.json();
}

export async function fetchVolumeMetadata(volumeId) {
  const response = await fetch(`${API_BASE}/volumes/${volumeId}/metadata`);
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({}))).detail ?? '';
    throw new Error(`Failed to fetch metadata: ${response.status} ${detail}`);
  }
  return response.json();
}

export async function fetchVolumeData(volumeId) {
  const response = await fetch(`${API_BASE}/volumes/${volumeId}/data`);
  if (!response.ok) throw new Error(`Failed to fetch volume data: ${response.status}`);
  return response.arrayBuffer();
}

/**
 * Resample a volume to target dimensions server-side (scipy.ndimage.zoom).
 * Returns { buffer: ArrayBuffer, newId: string, newDims: number[] }.
 */
export async function resampleVolume(volumeId, targetDims) {
  const response = await fetch(`${API_BASE}/volumes/${volumeId}/resample`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_dims: targetDims }),
  });
  if (!response.ok) throw new Error(`Resample failed: ${response.status}`);
  const buffer = await response.arrayBuffer();
  const newId   = response.headers.get('X-Volume-Id') ?? `${volumeId}_resampled`;
  const dimHdr  = response.headers.get('X-Volume-Dimensions');
  const newDims = dimHdr ? dimHdr.split(',').map(Number) : targetDims;
  return { buffer, newId, newDims };
}

/**
 * Register source volume onto target (rigid by default).
 * Returns { buffer: ArrayBuffer, newDims: number[], spacing: number[] }.
 */
export async function requestRegistration(sourceId, targetId, method = 'rigid') {
  const response = await fetch(`${API_BASE}/registration`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_id: sourceId, target_id: targetId, method }),
  });
  if (!response.ok) throw new Error(`Registration failed: ${response.status}`);
  const buffer  = await response.arrayBuffer();
  const dimHdr  = response.headers.get('X-Volume-Dimensions');
  const spHdr   = response.headers.get('X-Voxel-Spacing');
  const wcHdr   = response.headers.get('X-Window-Center');
  const wwHdr   = response.headers.get('X-Window-Width');
  console.log('[Registration] headers:', { dimHdr, spHdr, wcHdr, wwHdr });
  if (!dimHdr) throw new Error('Registration succeeded but server did not return X-Volume-Dimensions header. Check server logs for errors.');
  const newDims = dimHdr.split(',').map(Number);
  const spacing = spHdr ? spHdr.split(',').map(Number) : null;
  const windowCenter = wcHdr ? Number(wcHdr) : null;
  const windowWidth  = wwHdr ? Number(wwHdr) : null;
  return { buffer, newDims, spacing, windowCenter, windowWidth };
}

async function _json(response, what) {
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).detail ?? ''; } catch { /* body not JSON */ }
    const err = new Error(`${what} failed: ${response.status} ${detail}`.trim());
    err.status = response.status;   // 502 from /orthanc = the DICOM server is unreachable
    throw err;
  }
  return response.json();
}

/** Studies of a patient in Orthanc, newest first. */
export async function fetchOrthancStudies(patientId) {
  return _json(await fetch(`${API_BASE}/orthanc/patients/${encodeURIComponent(patientId)}/studies`), 'Orthanc studies');
}

/** Series of an Orthanc study (by Orthanc id), ordered by series number. */
export async function fetchOrthancSeries(orthancStudyId) {
  return _json(await fetch(`${API_BASE}/orthanc/studies/${orthancStudyId}/series`), 'Orthanc series');
}

/** Download an Orthanc series into the server and return its VolumeMetadata. */
export async function loadOrthancSeries(orthancSeriesId) {
  return _json(await fetch(`${API_BASE}/orthanc/series/${orthancSeriesId}/load`, { method: 'POST' }), 'Orthanc series load');
}

/** Study-level query of the DICOM server. At least one field must be non-empty. */
export async function queryOrthanc({ patientName = '', patientId = '', accession = '' }) {
  const response = await fetch(`${API_BASE}/orthanc/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ patient_name: patientName, patient_id: patientId, accession }),
  });
  return _json(response, 'DICOM query');
}

/** Download the given Orthanc studies and add their series to the volume list. */
export async function retrieveStudies(studyIds, releaseCurrent = false) {
  const response = await fetch(`${API_BASE}/orthanc/retrieve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ study_ids: studyIds, release_current: releaseCurrent }),
  });
  return _json(response, 'DICOM retrieve');
}
