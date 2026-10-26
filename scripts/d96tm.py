"""WGS84/ETRS89 lat/lng <-> Slovenian D96/TM (EPSG:3794) transverse Mercator, numpy-friendly.

D96 is ETRS89-based, so treating WGS84 as identical is good to well under a metre.
Formulas: Snyder, "Map Projections — A Working Manual" (1987), pp. 61–64.
"""
import numpy as np

A = 6378137.0
F = 1 / 298.257222101  # GRS80
E2 = F * (2 - F)
EP2 = E2 / (1 - E2)
K0 = 0.9999
LNG0 = np.radians(15.0)
FE, FN = 500000.0, -5000000.0


def _meridian_arc(phi):
    e4, e6 = E2 * E2, E2 * E2 * E2
    return A * ((1 - E2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi
                - (3 * E2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * np.sin(2 * phi)
                + (15 * e4 / 256 + 45 * e6 / 1024) * np.sin(4 * phi)
                - (35 * e6 / 3072) * np.sin(6 * phi))


def to_tm(lat, lng):
    phi, lam = np.radians(lat), np.radians(lng)
    n = A / np.sqrt(1 - E2 * np.sin(phi) ** 2)
    t = np.tan(phi) ** 2
    c = EP2 * np.cos(phi) ** 2
    a = (lam - LNG0) * np.cos(phi)
    m = _meridian_arc(phi)
    x = K0 * n * (a + (1 - t + c) * a ** 3 / 6 + (5 - 18 * t + t * t + 72 * c - 58 * EP2) * a ** 5 / 120)
    y = K0 * (m + n * np.tan(phi) * (a * a / 2 + (5 - t + 9 * c + 4 * c * c) * a ** 4 / 24
                                       + (61 - 58 * t + t * t + 600 * c - 330 * EP2) * a ** 6 / 720))
    return x + FE, y + FN


def from_tm(e, n):
    """Inverse of to_tm for scalars, by Newton iteration (converges to sub-millimetre in a few steps)."""
    lat, lng = 46.0, 15.0
    for _ in range(10):
        e0, n0 = to_tm(lat, lng)
        d = 1e-6
        e1, n1 = to_tm(lat + d, lng)
        e2, n2 = to_tm(lat, lng + d)
        jac = np.array([[(e1 - e0) / d, (e2 - e0) / d], [(n1 - n0) / d, (n2 - n0) / d]])
        dlat, dlng = np.linalg.solve(jac, [e - e0, n - n0])
        lat, lng = lat + dlat, lng + dlng
    return float(lat), float(lng)
