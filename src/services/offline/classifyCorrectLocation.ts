type ScanFlagFields = {
  isComplete?: boolean | null
  isSuccess?: boolean | null
  isWarning?: boolean | null
  isError?: boolean | null
}

/**
 * Correct factory+warehouse+position: Success vs Exist from asset flags.
 * - !isComplete → Success (nobody scanned yet)
 * - isComplete + (isSuccess | isWarning) → Exist (already Success or Exist)
 * - isComplete + neither (typically after WrongWposition/isError) → Success (recover)
 */
export function classifyCorrectLocationScan(flags: ScanFlagFields): 'Success' | 'Exist' {
  if (flags.isComplete !== true) return 'Success'
  if (flags.isSuccess === true || flags.isWarning === true) return 'Exist'
  return 'Success'
}

/** BE already has a finished scan on this row. */
export function isAssetCompletedByFlags(flags: ScanFlagFields): boolean {
  if (flags.isComplete !== true) return false
  return flags.isSuccess === true || flags.isWarning === true || flags.isError === true
}

/**
 * Map a completed asset at the **correct** location for re-scan / offline sync rewrite.
 * Same rules as classifyCorrectLocationScan. WrongWposition is only for location miss paths.
 */
export function scanResultFromCompletedFlags(
  flags: ScanFlagFields,
): 'Exist' | 'Success' {
  if (!isAssetCompletedByFlags(flags)) return 'Success'
  return classifyCorrectLocationScan(flags)
}
