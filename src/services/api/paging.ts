interface PagedResultLike<T> {
  items?: T[] | null
  totalCount: number
  page: number
  pageSize: number
  totalPage?: number
  hasNextPage?: boolean
  hasPreviousPage?: boolean
}

interface PageFetchProgress {
  page: number
  pageSize: number
  totalCount: number
  totalPage: number
  downloaded: number
}

/**
 * Walk paginated APIs until the last page is consumed.
 * Calls onPage after each successful page so callers can persist incrementally.
 * Prefetches page N+1 while onPage handles page N (depth 1).
 *
 * Continues while downloaded < totalCount even when a page is short or empty
 * (empty streak capped) — otherwise offline remap silently under-downloads.
 */
export async function fetchAllPages<T>(
  fetchPage: (page: number, pageSize: number) => Promise<{
    success?: boolean
    message?: string
    data?: PagedResultLike<T> | null
  }>,
  options?: {
    pageSize?: number
    onPage?: (items: T[], progress: PageFetchProgress) => void | Promise<void>
  },
): Promise<{ items: T[]; totalCount: number; downloaded: number }> {
  const pageSize = options?.pageSize ?? 500
  let page = 1
  let totalCount = 0
  let totalPage = 1
  let downloaded = 0
  let emptyStreak = 0
  const all: T[] = []
  let pending = fetchPage(page, pageSize)

  for (;;) {
    const res = await pending
    if (res.success === false) {
      throw new Error(res.message || 'Paged query failed')
    }
    const data = res.data
    const items = data?.items ?? []
    const reportedTotal = data?.totalCount
    if (reportedTotal != null && Number(reportedTotal) > 0) {
      totalCount = Number(reportedTotal)
    }
    const countForPages = totalCount > 0 ? totalCount : items.length
    const computedTotalPage = Math.max(1, Math.ceil(countForPages / pageSize) || 1)
    const reportedTotalPage = data?.totalPage
    if (reportedTotalPage != null && Number(reportedTotalPage) > 0) {
      totalPage = Math.max(1, Number(reportedTotalPage))
    } else {
      totalPage = Math.max(totalPage, computedTotalPage)
    }
    downloaded += items.length
    if (items.length === 0) emptyStreak += 1
    else emptyStreak = 0

    const expectedPages = Math.max(
      totalPage,
      totalCount > 0 ? Math.ceil(totalCount / pageSize) || 1 : 1,
    )
    const underTotal =
      Number.isFinite(totalCount) && totalCount > 0 && downloaded < totalCount
    // Keep going for short/empty pages when BE totalCount says more remain.
    // Stop once hasNextPage is false and we have reached totalPage (BE finished),
    // even if downloaded < totalCount (offset holes / inflated totalCount).
    const beFinished =
      data?.hasNextPage === false && page >= totalPage && totalPage > 0
    const hasNext =
      !beFinished &&
      page <= expectedPages + 5 &&
      emptyStreak < 3 &&
      (underTotal ||
        data?.hasNextPage === true ||
        (items.length > 0 && page < totalPage))

    if (hasNext) {
      pending = fetchPage(page + 1, pageSize)
    }

    if (options?.onPage) {
      await options.onPage(items, {
        page,
        pageSize,
        totalCount,
        totalPage,
        downloaded,
      })
    } else {
      all.push(...items)
    }

    if (!hasNext) {
      break
    }
    page += 1
  }

  return { items: all, totalCount, downloaded }
}
