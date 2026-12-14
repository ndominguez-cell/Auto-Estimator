import DocumentsPanel from '@/components/documents/DocumentsPanel';

export const revalidate = 0;

export default function DocumentsPage() {
  return (
    <div className="mx-auto w-full max-w-[1100px] px-7 pb-20 pt-6">
      <h1 className="text-[28px] font-medium leading-tight mb-2" style={{ color: 'var(--text)' }}>
        Documents
      </h1>
      <p className="text-[13.5px] mb-6" style={{ color: 'var(--text-muted)' }}>
        Every plan set, spec and addendum in the workspace, filed by project. Documents stay here
        after an estimate or bid is deleted — nothing is thrown away unless you delete it.
      </p>

      <DocumentsPanel library title="Document Library" />
    </div>
  );
}
