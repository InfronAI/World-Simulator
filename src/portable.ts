if (new URLSearchParams(location.search).get('guide') === '1') {
  void import('./guide/index')
} else {
  void import('./main')
}
