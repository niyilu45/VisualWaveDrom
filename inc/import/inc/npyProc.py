# -*- coding: utf-8 -*-
"""Read numeric NPY arrays without pickle; the first axis is time."""
from __future__ import print_function

import math
import os
from contextlib import contextmanager

_shared_arrays = None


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


def parse_npy(file_path, options):
    has_index = bool(options.get("hasIndex", False))
    maximum = int(options.get("maxColumns", 10000000))
    with open_array(file_path) as array:
        info = array_info(array, has_index)
        if array.size > maximum:
            raise ValueError("NPY array exceeds maxColumns (%d values)" % maximum)
        points = []
        previous = -1
        repeated = info["arrayLength"] > 1
        for row in range(info["rowCount"]):
            values = row_values(array, row)
            index = row
            if has_index:
                raw = values[0]
                if (array.dtype.kind == "c" and raw.imag != 0):
                    raise ValueError("NPY row %d sequence number has an imaginary part" % (row + 1))
                raw = raw.real
                if not math.isfinite(float(raw)) or raw < 0 or raw != int(raw) or raw >= maximum:
                    raise ValueError("NPY row %d has an invalid sequence number: %s" % (row + 1, raw))
                index = int(raw)
                if index < previous or (index == previous and not options.get("groupRepeatedSequence")):
                    raise ValueError("NPY row %d sequence numbers must be monotonically increasing" % (row + 1))
                repeated = repeated or index == previous
                previous = index
            for value in values[int(has_index):]:
                points.append({"index": index, "value": scalar_value(value), "lineNumber": row + 1})
        return {"points": points, "explicitIndex": has_index, "repeatedIndex": repeated,
                "sourceRowCount": info["rowCount"], "complexType": info["complexDetected"],
                "valueMode": "data", "npyData": True}
