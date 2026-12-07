import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Image, FileText, Figma, Globe2 } from 'lucide-react';
import QuickActionButton from './QuickActionButton';
import ScreenshotImportModal from './ScreenshotImportModal';
import FigmaImportModal from './FigmaImportModal';
import CloneWebsiteModal from './CloneWebsiteModal';
import { useProjectStore } from '../../store/projectStore';

export default function QuickActions({ onSelectAction }) {
  const navigate = useNavigate();
  const [activeModal, setActiveModal] = useState(null); // 'screenshot' | 'figma' | 'clone' | null
  const { fetchProjects } = useProjectStore();

  const handleGenerated = (project) => {
    // Refresh project list in store
    if (fetchProjects) {
      fetchProjects();
    }
  };

  // Each button only opens its own import form; none of them writes anything into the prompt bar.
  const handleActionClick = (modalType) => {
    setActiveModal(modalType);
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-center gap-2.5 select-none">
        <QuickActionButton
          icon={Image}
          label="Recreate a screenshot"
          onClick={() => handleActionClick('screenshot')}
          active={activeModal === 'screenshot'}
        />

        <QuickActionButton
          icon={Globe2}
          label="Clone a website"
          onClick={() => handleActionClick('clone')}
          active={activeModal === 'clone'}
        />

        <QuickActionButton
          icon={FileText}
          label="PDF / PPT to Website"
          onClick={() => navigate('/pdf-website')}
        />

        <QuickActionButton
          icon={Figma}
          label="Import from Figma"
          onClick={() => handleActionClick('figma')}
          active={activeModal === 'figma'}
        />

      </div>

      {/* Modals */}
      <ScreenshotImportModal
        isOpen={activeModal === 'screenshot'}
        onClose={() => setActiveModal(null)}
        onGenerated={handleGenerated}
      />

      <CloneWebsiteModal
        isOpen={activeModal === 'clone'}
        onClose={() => setActiveModal(null)}
      />

      <FigmaImportModal
        isOpen={activeModal === 'figma'}
        onClose={() => setActiveModal(null)}
        onGenerated={handleGenerated}
      />

    </>
  );
}
