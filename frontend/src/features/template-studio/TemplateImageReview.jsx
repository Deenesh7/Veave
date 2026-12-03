import React from 'react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { templateSiteService } from '../../services/templateSiteService';
import ImageResearchPreview from '../../components/dashboard/ImageResearchPreview';

// The Image Research Preview of the running website generation: the pictures the research browser found for the organisation, to approve before the pages are written.
export default function TemplateImageReview() {
  const job = useTemplateStudioStore((state) => state.job);
  const error = useTemplateStudioStore((state) => state.imageReviewError);
  const decide = useTemplateStudioStore((state) => state.decideImages);
  const upload = useTemplateStudioStore((state) => state.uploadReviewImage);
  if (!job?.imageResearch || job.status !== 'processing') return null;
  return <ImageResearchPreview source={{ review: job.imageResearch, jobId: job.id, error, decide, upload, blob: (jobId, imageId, variant, version) => templateSiteService.reviewImageBlob(jobId, imageId, variant, version) }} />;
}
