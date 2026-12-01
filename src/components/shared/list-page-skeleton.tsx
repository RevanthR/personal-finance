import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeaderSkeleton } from "@/components/ui/page-header";

// Generic loading state for list pages (Sync, Cards, Settings, Chits), so
// a tap shows the page frame at once instead of looking frozen.
export function ListPageSkeleton({ rows = 5, hero = true }: { rows?: number; hero?: boolean }) {
  return (
    <div className="space-y-4">
      <PageHeaderSkeleton className="mb-0" />
      {hero && (
        <Card>
          <CardContent className="p-4 flex items-center gap-3">
            <Skeleton className="h-9 w-9 rounded-full" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-28" />
            </div>
            <Skeleton className="h-8 w-20 rounded-md" />
          </CardContent>
        </Card>
      )}
      {Array.from({ length: rows }, (_, i) => (
        <Card key={i}>
          <CardContent className="p-3 flex items-center gap-3">
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="h-5 w-16" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
