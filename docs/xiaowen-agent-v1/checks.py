"""Reproduce the planning figures offline with Python 3.10+. No game or DB access."""
from math import comb, sqrt
from statistics import NormalDist


def tail(n, k, p):
    return sum(comb(n, i)*p**i*(1-p)**(n-i) for i in range(k, n+1))


def wilson(wins, n):
    z = NormalDist().inv_cdf(0.975)
    p = wins/n
    a = p + z*z/(2*n)
    b = z * sqrt(p*(1-p)/n + z*z/(4*n*n))
    return (a-b)/(1+z*z/n), (a+b)/(1+z*z/n)


def passes(n, better, worse, attempt=1):
    """Paired promotion rule, assuming complete, comparable pairs."""
    assert 0 <= better and 0 <= worse and better+worse <= n
    alpha = .05/(attempt*(attempt+1))
    return (better-worse)/n >= .05 and tail(better+worse, better, .5) <= alpha


def power(n, better_rate, worse_rate):
    """Illustration for i.i.d. pairs. No estimate of the actual Civ VI model."""
    assert 0 < better_rate+worse_rate <= 1
    discordance = better_rate+worse_rate
    p = better_rate/discordance
    result = 0.0
    for m in range(n+1):
        for b in range(m, -1, -1):
            if not passes(n,b,m-b):
                break
            result += (comb(n,m)*discordance**m*(1-discordance)**(n-m)
                       *comb(m,b)*p**b*(1-p)**(m-b))
    return result


if __name__ == '__main__':
    assert not passes(6,5,0) and passes(6,6,0) and not passes(6,6,0,2)
    assert passes(20,8,1) and not passes(20,7,1)
    assert abs(power(6,.15,.05)-.15**6) < 1e-10
    print('95% Wilson', {f'{k}/{n}':wilson(k,n) for k,n in [(10,10),(48,60),(60,60)]})
    for p in [.7,.8,.85,.9]:
        print('3 x 16/20 at true p, assuming every game completes',p,tail(20,16,p)**3)
    for n in [6,20,40,60,100]:
        print('first comparison, pairs, P(pass) at 15% better and 5% worse',n,power(n,.15,.05))
    for games in [8,10,20,32,40,60,100,200]:
        print('games, hours if 20/30/45 minutes per game',games,
              [round(games*m/60,2) for m in (20,30,45)])
