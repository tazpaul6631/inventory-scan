import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const NARROW_QUERY = '(max-width: 767px)'
const PAGINATOR_TEMPLATE =
  'FirstPageLink PrevPageLink PageLinks NextPageLink LastPageLink RowsPerPageDropdown CurrentPageReport'

/** Shared DataTable paginator: short report and 3 page links on phones, full report and 5 links on wider screens. */
export function useTablePaginator() {
  const { t } = useI18n()
  const narrow = ref(window.matchMedia(NARROW_QUERY).matches)
  const pageLinks = ref(narrow.value ? 3 : 5)

  function refreshPageLinks() {
    const matches = window.matchMedia(NARROW_QUERY).matches
    narrow.value = matches
    pageLinks.value = matches ? 3 : 5
  }

  const pageReportTemplate = computed(() =>
    t(narrow.value ? 'common.pageReport' : 'common.pageReportFull', {
      first: '{first}',
      last: '{last}',
      totalRecords: '{totalRecords}',
    }),
  )

  onMounted(() => window.addEventListener('resize', refreshPageLinks))
  onUnmounted(() => window.removeEventListener('resize', refreshPageLinks))

  return { narrow, pageLinks, paginatorTemplate: PAGINATOR_TEMPLATE, pageReportTemplate }
}
