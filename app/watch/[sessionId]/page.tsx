import { WatchRoomClient } from '@/components/WatchRoomClient';

interface WatchPageProps {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ token?: string }>;
}

export default async function WatchPage({
  params,
  searchParams,
}: WatchPageProps) {
  const { sessionId } = await params;
  const { token } = await searchParams;

  return <WatchRoomClient sessionId={sessionId} token={token || ''} />;
}
