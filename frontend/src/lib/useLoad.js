import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Load data when the component appears and whenever `load` changes; keep it stable with
 * `useCallback`. An answer that arrives after a newer request was made is dropped.
 */
export function useLoad(load) {
  const [state, setState] = useState({ loading: true, data: null, error: null })
  const latest = useRef(0)

  const reload = useCallback(async () => {
    const mine = ++latest.current
    try {
      const data = await load()
      if (mine === latest.current) setState({ loading: false, data, error: null })
    } catch (err) {
      if (mine === latest.current) setState((s) => ({ loading: false, data: s.data, error: err.message }))
    }
  }, [load])

  useEffect(() => {
    reload()
    return () => {
      latest.current++
    }
  }, [reload])

  return { ...state, reload }
}
