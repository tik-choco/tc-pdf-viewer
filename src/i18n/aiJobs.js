export function formatJobMessage(pattern, values) {
  return pattern.replace(/\{(\w+)\}/g, (_, key) => values[key]);
}

export function getAiJobKindLabel(job, messages) {
  if (job.type === 'summary') return messages.jobSummary;
  return job.type === 'translation' ? messages.jobTranslation : messages.jobOcr;
}

export function getAiJobTitle(job, messages) {
  return formatJobMessage(job.language ? messages.jobTranslationTitle : messages.jobTitle, {
    kind: getAiJobKindLabel(job, messages),
    language: job.language,
    name: job.pdfName,
  });
}

export function getAiJobStatusText(job, messages) {
  if (!job) return '';
  if (job.status === 'queued') return messages.jobQueued;
  if (job.status === 'cancelling') return messages.jobCancelling;
  if (job.status === 'cancelled') return messages.jobCancelled;
  if (job.status === 'failed') return messages[job.error] || messages.jobFailed;

  const progress = messages[job.progress];
  if (!progress) return job.status === 'complete' ? messages.jobComplete : messages.jobRunning;
  return formatJobMessage(progress, job);
}
