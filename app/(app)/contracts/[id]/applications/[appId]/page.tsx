import PayAppEditor from './PayAppEditor';

export const revalidate = 0;

export default async function PayApplicationPage(props: { params: Promise<{ id: string; appId: string }> }) {
  const params = await props.params;
  return (
    <div className="mx-auto w-full max-w-[1200px] px-7 pb-20 pt-6">
      <PayAppEditor sovId={params.id} appId={params.appId} />
    </div>
  );
}
