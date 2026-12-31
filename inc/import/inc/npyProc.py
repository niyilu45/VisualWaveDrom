# -*- coding: utf-8 -*-
"""Read numeric NPY arrays without pickle; the first axis is time."""
from __future__ import print_function

import math
import os
from contextlib import contextmanager

_shared_arrays = None


class ArrayLengthError(Exception):
    """The file is readable, but its indexed samples have different widths."""


@contextmanager
def shared_arrays():
    global _shared_arrays
    _shared_arrays = {}
    try:
        yield
    finally:
        for array in _shared_arrays.values():
            if getattr(array, "_mmap", None) is not None:
                array._mmap.close()
        _shared_arrays.clear()
        _shared_arrays = None


def shared_array_loads():
    return len(_shared_arrays or {})


@contextmanager
def open_array(file_path):
    try:
        import numpy as np
    except ImportError:
        raise ValueError("NPY import requires numpy in the Python runtime used by the service")
    array = None
    try:
        key = os.path.normcase(os.path.realpath(file_path))
        array = _shared_arrays.get(key) if _shared_arrays is not None else None
        if array is None:
            array = np.load(file_path, mmap_mode="r", allow_pickle=False)
        if not isinstance(array, np.ndarray):
            raise ValueError("expected a single .npy array, not an .npz archive")
        if array.dtype.kind not in "biufc" or array.dtype.hasobject:
            raise ValueError("NPY supports numeric/bool arrays only; object, pickle and structured dtypes are not supported")
        if (array.dtype.kind == "f" and array.dtype.itemsize > 8) or (array.dtype.kind == "c" and array.dtype.itemsize > 16):
            raise ValueError("NPY floating point dtype is too wide; use float16/32/64 or complex64/128")
        if not array.size:
            raise ValueError("NPY array is empty")
        if _shared_arrays is not None:
            _shared_arrays[key] = array
        yield array
    except (IOError, OSError, TypeError, ValueError) as error:
        raise ValueError("cannot read NPY: %s" % error)
    finally:
        cached = _shared_arrays is not None and any(item is array for item in _shared_arrays.values())
        if not cached and getattr(array, "_mmap", None) is not None:
            array._mmap.close()
        elif not cached and hasattr(array, "close"):
            array.close()


def scalar_value(value):
    if value.dtype.kind == "c":
        return {"real": scalar_value(value.real), "imag": scalar_value(value.imag)}
    if value.dtype.kind == "f" and not math.isfinite(float(value)):
        return "x"
    if value.dtype.kind == "b":
        return "1" if value else "0"
    return str(value)


def _change_mask(values):
    import numpy as np
    changed = np.empty(len(values), dtype=bool)
    changed[0] = True
    np.not_equal(values[1:], values[:-1], out=changed[1:])
    return changed


def compact_signal(values, indices, options, threshold, component=False):
    """Complete a numeric NPY column without creating a dictionary per sample."""
    import numpy as np

    # Keep the scalar path for unknowns, exact text and custom label/fill rules.
    if (options.get("tbl") not in (None, {}) or options.get("stateMap", {}) != {}
            or any(key in options for key in ("fillLeading", "fillMissing", "fillGap",
                                              "fillTrailing", "targetLength"))):
        return None
    floating = values.dtype.kind == "f"
    if floating and not np.isfinite(values).all():
        return None
    magnitude = max(abs(float(values.min())), abs(float(values.max())))
    if magnitude >= 2 ** 53:
        return None

    explicit = bool(options.get("hasIndex"))
    length = indices[-1] + 1
    changed = _change_mask(values)
    sparse = (explicit and options.get("sparseIndexedData") and length >= 2000
              and (np.count_nonzero(changed) * 8 <= length
                   or length - len(values) >= max(2000, threshold)))
    if sparse:
        offsets = np.flatnonzero(changed)
        values = values[offsets]
    elif length - indices[0] != len(values):
        # Repeat the previous sample only for internal gaps. The leading
        # unknowns are emitted separately, and sparse paths never expand.
        counts = np.diff(np.asarray(indices + [length], dtype=np.intp))
        values = np.repeat(values, counts)
        changed = _change_mask(values)

    integer = not floating or np.equal(values, np.trunc(values)).all()
    # Above the exact integer range even integral float16/32 values may
    # have a shorter decimal spelling (e.g. float16(57344) prints 57340).
    if integer and (not floating or magnitude < 2 ** (np.finfo(values.dtype).nmant + 1)):
        samples = values.astype(np.int64, copy=False).tolist()
    else:
        # float16/32 must use NumPy's shortest decimal, not the wider binary
        # float produced by tolist() (e.g. 0.1 instead of 0.10000000149).
        numbers = values.tolist() if values.itemsize == 8 else map(float, map(str, values))
        samples = [int(v) if v.is_integer() else v for v in numbers]
    result = {"pointCount": len(indices), "firstIndex": indices[0], "lastIndex": indices[-1],
              "explicitIndex": explicit, "data": [], "sampleKind": "bus"}
    if sparse:
        result.update(wave="", sparseImport={"data": True, "numeric": True},
                      changePoints={"sampleStep": 1, "totalSamples": length,
                                    "indices": [indices[i] for i in offsets], "values": samples})
    else:
        if not integer:
            result["sampleKind"] = "analog"
        else:
            states = set()
            for sample in samples:
                states.add(sample)
                if len(states) > 16:
                    result["sampleKind"] = "analog"
                    break
        # Raw real labels distinguish signed zeros, unlike normalized I/Q.
        if floating and not component:
            signs = np.signbit(values)
            changed[1:] |= signs[1:] != signs[:-1]
        wave = np.full(length, ord("."), dtype=np.uint8)
        if indices[0]:
            wave[0] = ord("x")
            samples[:0] = [None] * indices[0]
        wave[indices[0]:][changed] = ord("=")
        result.update(wave=wave.tobytes().decode("ascii"), samples=samples)
    return result


def row_values(array, row):
    return array.reshape(1) if array.ndim == 0 else array[row:row + 1].reshape(-1, order="C")


def array_info(array, has_index):
    width = 1
    for size in array.shape[1:]:
        width *= size
    if has_index and (array.ndim < 2 or width < 2):
        raise ValueError("NPY first-column sequence requires at least two columns")
    # One preview can be shared by indexed and unindexed rules for this file.
    first_rows = 1
    if width > 1 and array.shape[0] > 1:
        indices = array[(slice(0, 10001),) + (0,) * (array.ndim - 1)]
        while first_rows < len(indices) and indices[first_rows] == indices[0]:
            first_rows += 1
    length = (width - 1) * first_rows if has_index else width
    if width > 10000 or length > 10000:
        raise ValueError("NPY has %d elements per time point; maximum is 10000 (check the time axis)" % max(width, length))
    return {"dtype": str(array.dtype), "shape": list(array.shape),
            "rowCount": int(array.shape[0]) if array.ndim else 1,
            "arrayLength": length, "firstIndexRows": first_rows,
            "complexDetected": array.dtype.kind == "c"}


def preview_npy(file_path, options):
    has_index = bool(options.get("hasIndex", False))
    start = max(1, int(options.get("startLine", 1)))
    count = min(500, max(1, int(options.get("lineCount", 5))))
    with open_array(file_path) as array:
        info = array_info(array, has_index)
        if start > info["rowCount"]:
            raise ValueError("NPY start row exceeds total rows %d" % info["rowCount"])
        lines = []
        for row in range(start - 1, min(info["rowCount"], start - 1 + count)):
            values = row_values(array, row)
            cells = []
            for value in values[int(has_index):int(has_index) + 64]:
                item = scalar_value(value)
                if isinstance(item, dict):
                    imag = item["imag"]
                    cells.append("(%s%s%sj)" % (item["real"], "" if imag.startswith("-") else "+", imag))
                else:
                    cells.append(item)
            if len(values) - int(has_index) > 64:
                cells.append("...")
            lines.append({"number": row + 1, "text": "\t".join(cells)})
        return {"npyPreview": True, "npy": info, "lines": lines,
                "totalLines": info["rowCount"], "startLine": start, "lineCount": count,
                "hasMore": start - 1 + len(lines) < info["rowCount"],
                "sequenceColumnHidden": has_index}


@contextmanager
def _open_rows(file_path, options):
    has_index = bool(options.get("hasIndex", False))
    maximum = int(options.get("maxColumns", 10000000))
    with open_array(file_path) as array:
        import numpy as np
        info = array_info(array, has_index)
        if array.size > maximum:
            raise ValueError("NPY array exceeds maxColumns (%d values)" % maximum)
        matrix = np.asarray(array).reshape(info["rowCount"], -1, order="C")
        indices = range(info["rowCount"])
        repeated = False
        if has_index:
            previous = -1
            for row, raw in enumerate(matrix[:, 0]):
                if array.dtype.kind == "c" and raw.imag != 0:
                    raise ValueError("NPY row %d sequence number has an imaginary part" % (row + 1))
                raw = raw.real
                # NumPy 2 can round a Python limit to the sample dtype (e.g.
                # float16 rounds 2049 down to 2048). Compare native numbers.
                value = raw.item()
                if not math.isfinite(value) or value < 0 or value != int(value) or value >= maximum:
                    raise ValueError("NPY row %d has an invalid sequence number: %s" % (row + 1, raw))
                index = int(value)
                if index < previous or (index == previous and not options.get("groupRepeatedSequence")):
                    raise ValueError("NPY row %d sequence numbers must be monotonically increasing" % (row + 1))
                repeated = repeated or index == previous
                previous = index
            indices = matrix[:, 0].real
        yield matrix[:, int(has_index):], indices, info, repeated


def parse_npy(file_path, options):
    with _open_rows(file_path, options) as (matrix, indices, info, repeated):
        points = [{"index": int(index), "value": scalar_value(value), "lineNumber": row + 1}
                  for row, index in enumerate(indices) for value in matrix[row]]
        return {"points": points, "explicitIndex": bool(options.get("hasIndex")),
                "repeatedIndex": repeated or info["arrayLength"] > 1,
                "sourceRowCount": info["rowCount"], "complexType": info["complexDetected"],
                "valueMode": "data", "npyData": True}


@contextmanager
def open_columns(file_path, options):
    """Expose signal columns only while the underlying NPY mapping is open."""
    with _open_rows(file_path, options) as (matrix, indices, info, repeated):
        if repeated:
            import numpy as np
            # Equal sequence numbers form one sample, in row-major element order.
            first = info["firstIndexRows"]
            boundaries = np.flatnonzero(indices[1:] != indices[:-1]) + 1
            sizes = np.diff(np.r_[0, boundaries, len(indices)])
            bad = np.flatnonzero(sizes != first)
            if len(bad):
                group = bad[0]
                row = boundaries[group - 1]
                raise ArrayLengthError(
                    "line %d: sequence %d has %d array elements; expected %d (from sequence %d)"
                    % (row + 1, indices[row], sizes[group] * matrix.shape[1],
                       info["arrayLength"], indices[0])
                )
            indices = indices[::first]
            matrix = matrix.reshape(len(indices), info["arrayLength"])
        if options.get("hasIndex"):
            indices = [int(index) for index in indices]
        yield indices, matrix.T, info["complexDetected"]
